import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import verifier from '../scripts/verifyNativeExport.js';
import resetDatabase from '../utils/resetDatabase.js';
import { pdf, skip, startConference } from './nativeOperationsFixture.mjs';

test('archive, reopen and export', { skip }, async t => {
    const c = await startConference(t);
    const { db, draft, call } = c;
    const base = `/drafts/${draft}`;
    const program = `/native-chair/${draft}/program`;
    const open = await c.addPaper('Open paper', { coauthors: [{ name: 'Cora Author', email: 'coauthor@example.test' }] });
    const undecided = await c.addPaper('Undecided paper', { by: 'coauthor' });
    const leadPaper = await c.addPaper('Lead conflict paper', { by: 'lead' });
    const demo = await c.addPaper('Demo paper', { by: 'author', track: 'demos' });
    const withdrawn = await c.addPaper('Withdrawn paper');
    await c.withdraw(withdrawn);
    await c.decide(open);
    await c.decide(leadPaper);
    async function review(submission, comments, submitted = true) {
        const { rows: [assignment] } = await db.query(`INSERT INTO native_review_assignment (draft_id, track, submission_id, appointment_id, assigned_by)
            VALUES ($1, 'research', $2, $3, $4) RETURNING id`, [draft, submission, c.appointment, c.actors.lead]);
        const { rows: [row] } = await db.query(`INSERT INTO native_review (assignment_id, draft) VALUES ($1, '{"text":"PRIVATE-DRAFT"}') RETURNING id`, [assignment.id]);
        if (submitted) await db.query(`INSERT INTO native_review_revision (review_id, version, request_id, form_version, submission_version, recommendation, confidence, comments_to_authors)
            VALUES ($1, 1, $2, 1, 1, 2, 4, $3)`, [row.id, randomUUID(), comments]);
    }
    await review(open, 'Open review');
    await review(undecided, '', false);
    await review(leadPaper, 'CONFLICTED-REVIEW');
    const { rows: [{ id: hall }] } = await db.query(`INSERT INTO native_program_room (draft_id, name) VALUES ($1, 'Hall') RETURNING id`, [draft]);
    const { body: session } = await call(`${program}/sessions`, { method: 'POST', body: { title: 'Talks', roomId: hall, startsAt: '2028-05-10T09:00', endsAt: '2028-05-10T10:00' } });
    for (const [paper, from, to] of [[open, '09:00', '09:20'], [leadPaper, '09:20', '09:40']]) {
        assert.equal((await call(`${program}/slots`, { method: 'POST', body: { submissionId: paper, sessionId: session.id, authorName: 'Ada Author', presenter: 0,
            startsAt: `2028-05-10T${from}`, endsAt: `2028-05-10T${to}` } })).status, 201);
    }
    await call(`${program}/publication`, { method: 'POST', body: { digest: (await call(program)).body.digest } });

    await t.test('only the lead chair with MFA can archive, reopen or export', async () => {
        for (const [method, path] of [['GET', 'archive'], ['POST', 'archive'], ['POST', 'reopen'], ['GET', 'export']]) {
            for (const actor of ['assistant', 'reviewer', 'author', 'outsider']) {
                assert.equal((await call(`${base}/${path}`, { method, actor })).status, 404, `${actor} ${path}`);
            }
            assert.equal((await call(`${base}/${path}`, { method, headers: { 'x-mfa': 'false' } })).status, 403);
            assert.equal((await call(`${base}/${path}`, { method, headers: { 'x-unverified': '1' } })).status, 403);
        }
        assert.equal((await call(`${base}/reopen`, { method: 'POST' })).status, 409, 'not archived');
    });

    await t.test('the export verifies, and holds nothing the lead chair cannot open', async () => {
        const response = await c.request(`${base}/export`);
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-disposition'), /conference-export-2028\.tar/);
        const tar = Buffer.from(await response.arrayBuffer());
        const { manifest, problems } = verifier.verifyExport(tar);
        assert.deepEqual(problems, []);
        assert.equal(manifest.exported_by, c.actors.lead);
        assert.equal(manifest.omissions.submissions, 2, 'the conflicted and the withdrawn paper');
        for (const table of ['native_review', 'native_chair_address']) assert.ok(manifest.omissions.tables_not_exported.includes(table), table);
        assert.deepEqual(manifest.files.map(file => file.submission_id).sort(), [open, undecided, demo].sort());
        const text = tar.toString('latin1');
        assert.match(text, /Open review/);
        assert.match(text, /SECRET-RATIONALE/, 'the lead chair can see this decision');
        for (const secret of ['CONFLICTED-REVIEW', 'PRIVATE-DRAFT', 'Withdrawn paper', withdrawn, leadPaper, 'coauthor@example.test']) {
            assert.equal(text.includes(secret), false, secret);
        }
        const program = JSON.parse(text.slice(text.indexOf('{\n  "version": 1,\n  "published_at"')).split('\n}\n')[0] + '\n}');
        assert.match(JSON.stringify(program), /Lead conflict paper/, 'as everyone in the conference sees it');
        const revisions = JSON.parse(text.slice(text.indexOf('[', text.indexOf('data/native_submission_revision.json') + 400)).split('\n]\n')[0] + '\n]');
        const revision = id => revisions.find(row => row.submission_id === id);
        assert.deepEqual([revision(undecided).author_email, revision(undecided).coauthors], [null, null], 'still anonymous');
        assert.deepEqual([revision(open).author_email, revision(open).coauthors], ['author@example.test', [{ name: 'Cora Author' }]]);
        assert.equal(revision(demo).author_email, 'author@example.test');

        const damaged = Buffer.from(tar);
        damaged[tar.indexOf('%PDF')] ^= 1;
        assert.match(verifier.verifyExport(damaged).problems[0], /does not match its checksum/);
        assert.throws(() => verifier.verifyExport(tar.subarray(0, tar.length - 2048)), /cut short|no manifest/);
    });

    await t.test('every native table is guarded', async () => {
        const { rows } = await db.query(`SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
            AND (c.relname LIKE 'native\\_%' OR c.relname IN ('conference_draft', 'conference_publication', 'draft_track_policy'))
            AND c.relname <> 'native_conference_archive' AND NOT EXISTS (SELECT 1 FROM pg_trigger g JOIN pg_proc f ON f.oid = g.tgfoid
                WHERE g.tgrelid = c.oid AND f.proname = 'refuse_archived_write' AND g.tgenabled = 'O' AND g.tgtype = 31)`);
        assert.deepEqual(rows, [], 'add the refuse_archived_write trigger to these tables');
    });

    await t.test('an archived conference refuses writes on every path and stays readable', async () => {
        // Listing reviewers normally marks this row as expired, which an archive must not trip over.
        await db.query(`INSERT INTO native_reviewer_invitation (draft_id, track, email, invited_by, expires_at)
            VALUES ($1, 'research', 'expired@example.test', $2, now() - INTERVAL '1 day')`, [draft, c.actors.lead]);
        const archived = await call(`${base}/archive`, { method: 'POST' });
        assert.deepEqual([archived.status, archived.body.archived], [201, true]);
        assert.equal((await call(`${base}/archive`, { method: 'POST' })).status, 409);
        const readOnly = 'This conference is archived and read-only. The lead chair can reopen it.';
        const itemPath = `/native-author/${draft}/tracks/demos/submissions/${demo}`;
        for (const [url, options] of [
            [`${program}/rooms`, { body: { name: 'Late room' } }],
            [`${program}/publication`, { body: { digest: (await call(program)).body.digest } }],
            [`/drafts/${draft}/reviewer-invitations`, { body: { track: 'research', email: 'late@example.test' } }],
            [`/drafts/${draft}/chair-invitations`, { body: { email: 'late@example.test' } }],
            [`/native-chair/${draft}/submissions/${open}/conflict`, { actor: 'assistant' }],
            [`/native-author/${draft}/tracks/research/submissions`, { actor: 'author', form: true }]
        ]) {
            const { form, ...rest } = options;
            let result;
            if (form) {
                const body = new FormData();
                body.append('submission', JSON.stringify({ submissionId: randomUUID(), title: 'Late', abstract: 'Late', coauthors: [] }));
                body.append('file', new Blob([pdf], { type: 'application/pdf' }), 'paper.pdf');
                const response = await fetch(`${c.root}${url}`, { method: 'POST', headers: { Authorization: 'Bearer author' }, body });
                result = { status: response.status, body: await response.json() };
            } else result = await call(url, { method: 'POST', ...rest });
            assert.deepEqual([result.status, result.body?.error], [409, readOnly], url);
        }
        assert.equal((await call(itemPath, { actor: 'author' })).status, 200);

        // Straight at the database, for tables that no route above reaches.
        for (const sql of [
            'UPDATE native_review SET draft = NULL WHERE assignment_id IN (SELECT id FROM native_review_assignment WHERE draft_id = $1)',
            'UPDATE native_review_revision SET confidence = 1 WHERE review_id IN (SELECT v.id FROM native_review v JOIN native_review_assignment a ON a.id = v.assignment_id WHERE a.draft_id = $1)',
            'DELETE FROM native_decision_release WHERE submission_id IN (SELECT id FROM native_submission WHERE draft_id = $1)',
            'DELETE FROM native_submission_file WHERE submission_id IN (SELECT id FROM native_submission WHERE draft_id = $1)',
            'DELETE FROM native_submission WHERE draft_id = $1',
            'UPDATE draft_track_policy SET deadline = now() WHERE draft_id = $1',
            'DELETE FROM conference_publication WHERE draft_id = $1',
            "UPDATE conference_draft SET name = 'Renamed' WHERE id = $1",
            'DELETE FROM conference_draft WHERE id = $1'
        ]) await assert.rejects(db.query(sql, [draft]), { code: 'CQ001' }, sql);

        for (const [url, actor] of [[program, 'lead'], [`/drafts/${draft}/reviewer-invitations`, 'lead'], [`/native-program/${draft}`, 'author'],
            [`/native-chair/${draft}/submissions`, 'assistant'], [`${base}/archive`, 'lead'], [`${base}/export`, 'lead']]) {
            assert.equal((await c.request(url, { actor })).status, 200, url);
        }
        const other = randomUUID();
        await c.addConference(other, 'Other conference');
        assert.equal((await call(`/native-chair/${other}/program/rooms`, { method: 'POST', body: { name: 'Hall' } })).status, 201, 'other conferences are unaffected');
    });

    await t.test('reopening restores writes, and archiving waits for a write in progress', async () => {
        assert.equal((await call(`${base}/reopen`, { method: 'POST' })).body.archived, false);
        assert.equal((await call(`${program}/rooms`, { method: 'POST', body: { name: 'Annex' } })).status, 201);

        const writer = await db.connect();
        try {
            await writer.query('BEGIN');
            await writer.query("INSERT INTO native_program_room (draft_id, name) VALUES ($1, 'In progress')", [draft]);
            let finished = false;
            const archiving = call(`${base}/archive`, { method: 'POST' }).then(result => { finished = true; return result; });
            await new Promise(resolve => setTimeout(resolve, 200));
            assert.equal(finished, false);
            await writer.query('COMMIT');
            assert.equal((await archiving).status, 201);
        } finally {
            writer.release();
        }
        const { body } = await call(`${base}/archive`);
        assert.equal(body.history.length, 2);
        assert.ok(body.history[1].reopened_at);
    });

    await t.test('an imported edition can still be deleted, keeping its conflicts', async () => {
        assert.equal((await call(`${base}/reopen`, { method: 'POST' })).status, 200);
        const { rows: [series] } = await db.query("INSERT INTO conference_series (workspace_id, name) VALUES ($1, 'Imported') RETURNING id", [c.workspace]);
        const { rows: [edition] } = await db.query('INSERT INTO edition (workspace_id, conference_id, year) VALUES ($1, $2, 2028) RETURNING id', [c.workspace, series.id]);
        const { rows: [paper] } = await db.query("INSERT INTO paper (workspace_id, edition_id, title, conflicts_complete) VALUES ($1, $2, 'Imported', false) RETURNING id", [c.workspace, edition.id]);
        await db.query(`INSERT INTO native_import_continuation (draft_id, workspace_id, year, edition_id, paper_id, participant_id, title, track, nominated_email, nominated_by, expires_at)
            VALUES ($1, $2, 2028, $3, $4, 1, 'Imported', 'research', 'imported@example.test', $5, now() + INTERVAL '1 day')`, [draft, c.workspace, edition.id, paper.id, c.actors.lead]);
        assert.equal((await call(`${base}/archive`, { method: 'POST' })).status, 201);
        await assert.rejects(db.query("UPDATE native_import_continuation SET source_conflicts = '{x}', title = 'Changed' WHERE draft_id = $1", [draft]), { code: 'CQ001' });
        await db.withWorkspace(c.workspace, resetDatabase);
        const { rows } = await db.query('SELECT source_conflicts, EXISTS (SELECT 1 FROM paper WHERE id = $2) AS kept FROM native_import_continuation WHERE draft_id = $1', [draft, paper.id]);
        assert.deepEqual(rows, [{ source_conflicts: ['unknown:rows'], kept: false }]);
    });

    await t.test('deleting the workspace removes an archived conference', async () => {
        await db.query('DELETE FROM workspace WHERE id = $1', [c.workspace]);
        const { rows } = await db.query('SELECT 1 FROM native_submission WHERE draft_id = $1 UNION ALL SELECT 1 FROM native_conference_archive WHERE draft_id = $1', [draft]);
        assert.deepEqual(rows, []);
    });
});
