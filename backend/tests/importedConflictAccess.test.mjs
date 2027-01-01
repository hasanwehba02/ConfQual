import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { startImportedConference } from './importedConflictFixture.mjs';
import { skip } from './nativeOperationsFixture.mjs';

test('an unidentified imported conflict closes only its own paper, until an operator identifies the person', { skip }, async t => {
    const { db, draft, actors, emails, addPaper, call, request, chairUrl, nominationsUrl, post, appointments, assign, person, importPaper, link,
        reviewerAnswers, reviewerAll, chairAnswers, chairAll, counts, canRevoke } = await startImportedConference(t);
    const unnamed = await person('someone@example.test');
    const [closed, decided, open] = [await addPaper('CLOSED-TITLE'), await addPaper('DECIDED-TITLE'), await addPaper('OPEN-TITLE')];
    const continuation = await link(await importPaper('Imported closed', [unnamed]), closed);
    const decidedLink = await link(await importPaper('Imported decided', [unnamed]), decided);
    await link(await importPaper('Imported open'), open);
    const assignments = {};
    const oldPreview = {};
    for (const id of [closed, decided, open]) {
        for (const name of ['reviewer', 'outsider']) {
            const created = await assign(id, name);
            assert.equal(created.status, 201, created.text);
            assignments[`${id}/${name}`] = created.body.id;
            assert.deepEqual(await reviewerAnswers(name, id), reviewerAll(true));
        }
        assert.equal((await post(`${chairUrl}/decisions/${id}`, 'lead', { requestId: randomUUID(), version: 0, outcome: 'accept', rationale: 'Synthetic', message: 'DECISION-MESSAGE' })).status, 201);
        [oldPreview[id]] = (await post(`${chairUrl}/decision-preview`, 'lead', { submissionIds: [id] })).body;
    }
    const release = async (id, contentHash, actor = 'lead') =>
        (await post(`${chairUrl}/decision-releases`, actor, { papers: [{ submissionId: id, version: 1, contentHash }] })).body[0].status;
    for (const id of [closed, open]) assert.equal(await release(id, oldPreview[id].contentHash), 'released');

    const room = (await post(`${chairUrl}/program/rooms`, 'lead', { name: 'Room' })).body;
    const times = { startsAt: '2028-09-01T09:00', endsAt: '2028-09-01T12:00' };
    const session = (await post(`${chairUrl}/program/sessions`, 'lead', { title: 'Session', chairName: '', roomId: room.id, ...times })).body;
    const slot = (id, hour) => ({ sessionId: session.id, submissionId: id, authorName: `Author of ${id === closed ? 'CLOSED' : 'OPEN'}`, presenter: 0, startsAt: `2028-09-01T${hour}:00`, endsAt: `2028-09-01T${hour}:30` });
    const slots = {};
    for (const [id, hour] of [[closed, '09'], [open, '10']]) slots[id] = (await post(`${chairUrl}/program/slots`, 'lead', slot(id, hour))).body.id;
    await db.query("INSERT INTO native_camera_ready (submission_id, version, content, uploaded_by) VALUES ($1, 1, 'x', $2), ($3, 1, 'x', $2)", [closed, actors.author, open]);
    const editor = actor => call(`${chairUrl}/program`, { actor });
    const publish = async () => assert.equal((await post(`${chairUrl}/program/publication`, 'lead', { digest: (await editor('lead')).body.digest })).status, 201);
    const published = async () => (await call(`/native-program/${draft}`, { actor: 'author' })).text;
    assert.equal(await counts(), null);
    for (const actor of ['lead', 'assistant']) assert.deepEqual(await chairAnswers(actor, closed), chairAll(true));

    await db.query('UPDATE researcher SET email = NULL WHERE id = $1', [unnamed.researcher]);

    await t.test('no reviewer or chair can read or change it', async () => {
        for (const name of ['reviewer', 'outsider']) {
            assert.deepEqual(await reviewerAnswers(name, closed), reviewerAll(false), name);
            assert.equal((await post(`/native-reviewers/${draft}/assignments/${closed}/conflict`, name, { certain: true })).status, 404);
        }
        const assignment = `review-assignments/${assignments[`${closed}/reviewer`]}`;
        for (const actor of ['lead', 'assistant']) {
            assert.deepEqual(await chairAnswers(actor, closed), chairAll(false), actor);
            assert.deepEqual((await call(`${chairUrl}/camera-ready`, { actor })).body.map(row => row.submission_id), [open]);
            assert.equal((await request(`${chairUrl}/camera-ready/${closed}/1`, { actor })).status, 404);
            for (const [url, method, body] of [
                [`submissions/${closed}/conflict`, 'POST', {}],
                [`decisions/${closed}`, 'POST', { requestId: randomUUID(), version: 1, outcome: 'reject', rationale: 'Synthetic', message: '' }],
                [`decisions/${closed}/meta-review`, 'POST', { requestId: randomUUID(), version: 0, body: 'Synthetic' }],
                [assignment, 'DELETE'], [`${assignment}/extension`, 'PUT', { until: '2031-01-01T00:00:00.000Z' }], [`${assignment}/reminder`, 'POST', {}]
            ]) assert.equal((await call(`${chairUrl}/${url}`, { actor, method, body })).status, 404, `${method} ${url}`);
        }
        const exported = await (await request(`/drafts/${draft}/export`)).text();
        assert.ok(exported.includes(open) && !exported.includes(closed), 'the export leaves it out');
    });

    await t.test('the program editor shows only that a place is taken', async () => {
        for (const actor of ['lead', 'assistant']) {
            const { text, body } = await editor(actor);
            assert.ok(!text.includes('CLOSED') && !text.includes(closed));
            assert.deepEqual(body.papers.map(row => row.id), [open]);
            assert.deepEqual(body.sessions[0].slots.map(row => [row.id, row.withheld]), [[slots[closed], true], [slots[open], false]]);
        }
        for (const [url, method, body] of [
            ['slots', 'POST', slot(closed, '11')], [`slots/${slots[closed]}`, 'PUT', slot(open, '11')],
            [`slots/${slots[closed]}`, 'DELETE'], [`sessions/${session.id}`, 'DELETE'],
            [`sessions/${session.id}`, 'PUT', { title: 'Session', chairName: '', roomId: room.id, ...times, startsAt: '2028-09-01T10:00' }]
        ]) {
            const answer = await call(`${chairUrl}/program/${url}`, { method, body });
            assert.equal(answer.status, 409, `${method} ${url} ${answer.text}`);
            assert.ok(!answer.text.includes('CLOSED'));
        }
        await publish();
        assert.ok(!(await published()).includes('CLOSED') && (await published()).includes('OPEN-TITLE'), 'a paper not yet in the program stays out');
    });

    await t.test('a decision recorded before the block cannot be released', async () => {
        for (const actor of ['lead', 'assistant']) {
            assert.equal((await post(`${chairUrl}/decision-preview`, actor, { submissionIds: [decided] })).body[0].status, 'unavailable');
            assert.equal(await release(decided, oldPreview[decided].contentHash, actor), 'unavailable');
        }
        assert.equal((await db.query('SELECT 1 FROM native_decision_release WHERE submission_id = $1', [decided])).rowCount, 0);
    });

    await t.test('chairs see how many papers are closed and why, but not which one or who', async () => {
        for (const actor of ['lead', 'assistant']) assert.deepEqual(await counts(actor), { track: 'research', blocked: 2, on_hold: 0 });
        assert.equal((await call(`${chairUrl}/import-notices`, { actor: 'outsider' })).status, 404);
        const refused = await assign(closed, 'coauthor');
        assert.equal(refused.status, 409);
        assert.match(refused.body.error, /does not say who it belongs to/);
        assert.ok(!refused.text.includes('CLOSED') && !refused.text.includes('example.test'));
        const row = (await call(nominationsUrl)).body.find(item => item.id === continuation);
        assert.equal(row.unidentifiedConflict, true);
        assert.deepEqual([row.submissionId, row.nativeStatus], [null, null]);
    });

    await t.test('another paper of the same track and import stays open', async () => {
        assert.deepEqual(await reviewerAnswers('reviewer', open), reviewerAll(true));
        assert.deepEqual(await chairAnswers('lead', open), chairAll(true));
        const fresh = await addPaper('Fresh paper');
        const options = (await call(`${chairUrl}/submissions/${open}/reviewer-options`)).body.reviewers.find(row => row.appointment_id === appointments.reviewer);
        const suggested = await post(`${chairUrl}/reviewers/research/suggestions`, 'lead', { reviewersPerPaper: 3, maxPerReviewer: 10 });
        assert.equal(suggested.status, 200, suggested.text);
        assert.equal(suggested.body.on_hold, 1, 'the undecided closed paper');
        assert.ok(!suggested.text.includes(decided));
        const row = suggested.body.suggestions.find(item => item.submission_id === fresh && item.appointment_id === appointments.reviewer);
        assert.match(row.reason, new RegExp(`Has ${options.papers} of`), 'the workload does not show the hidden assignments');
        const apply = submissionId => post(`${chairUrl}/reviewers/research/suggestions/apply`, 'lead',
            { maxPerReviewer: 10, assignments: [{ submissionId, appointmentId: appointments.coauthor }] });
        assert.equal((await apply(decided)).status, 409);
        assert.equal((await apply(fresh)).status, 201);
    });

    await t.test('the author keeps the paper and its released decision', async () => {
        const own = `/native-author/${draft}/tracks/research/submissions`;
        assert.ok((await call(own, { actor: 'author' })).body.some(row => row.id === closed));
        assert.equal((await call(`${own}/${closed}`, { actor: 'author' })).status, 200);
        assert.equal((await request(`${own}/${closed}/revisions/1/file`, { actor: 'author' })).status, 200);
        const { content } = (await call(`${own}/${closed}/decision`, { actor: 'author' })).body;
        assert.equal(content.message, 'DECISION-MESSAGE');
        assert.equal(content.reviews.length, 2);
        await db.query(`INSERT INTO native_stage_window (draft_id, track, stage, version, opens_at, closes_at, set_by)
            VALUES ($1, 'research', 'rebuttal', 1, now() - INTERVAL '1 hour', now() + INTERVAL '1 hour', $2)`, [draft, actors.lead]);
        assert.equal((await call(`${own}/${closed}/rebuttal`, { actor: 'author' })).body.reviews.length, 2);
        await db.query("DELETE FROM native_stage_window WHERE draft_id = $1 AND stage = 'rebuttal'", [draft]);
        assert.ok((await call(`/native-camera-ready/${draft}`, { actor: 'author' })).body.some(row => row.submission_id === closed && row.eligible));
    });

    await t.test('no chair can revoke reviewers on the track meanwhile', async () => {
        assert.equal(await canRevoke(), false);
        const denied = await call(`${chairUrl}/reviewer-appointments/${appointments.coauthor}`, { method: 'DELETE' });
        assert.equal(denied.status, 403);
        assert.match(denied.body.error, /ask your operator/);
    });

    await t.test('identifying the person reopens it for everyone else', async () => {
        for (const id of [continuation, decidedLink]) {
            await db.query(`UPDATE native_import_continuation SET source_conflicts = array_replace(COALESCE(source_conflicts, import_conflict_keys(id)),
                'unknown:' || $2::int, import_conflict_key(id, $3)) WHERE id = $1`, [id, unnamed.id, emails.reviewer]);
        }
        assert.deepEqual(await reviewerAnswers('reviewer', closed), reviewerAll(false), 'the person named');
        assert.deepEqual(await reviewerAnswers('outsider', closed), reviewerAll(true));
        for (const actor of ['lead', 'assistant']) assert.deepEqual(await chairAnswers(actor, closed), chairAll(true), actor);
        assert.equal(await counts(), null);
        assert.equal((await assign(closed, 'coauthor')).status, 201);
        assert.equal(await canRevoke(), true);
        const [ready] = (await post(`${chairUrl}/decision-preview`, 'lead', { submissionIds: [decided] })).body;
        assert.equal(ready.status, 'ready');
        assert.equal(await release(decided, ready.contentHash), 'released');

        // A paper that is already in the published program keeps its place in later versions.
        await publish();
        assert.ok((await published()).includes('CLOSED-TITLE'));
        const { rows: [{ kept }] } = await db.query('SELECT source_conflicts AS kept FROM native_import_continuation WHERE id = $1', [continuation]);
        await db.query("UPDATE native_import_continuation SET source_conflicts = ARRAY['unknown:rows'] WHERE id = $1", [continuation]);
        assert.ok(!(await editor('lead')).text.includes('CLOSED'));
        await publish();
        assert.ok((await published()).includes('CLOSED-TITLE'));
        await db.query('UPDATE native_import_continuation SET source_conflicts = $2 WHERE id = $1', [continuation, kept]);

        // The same record can name a chair.
        await db.query('UPDATE native_import_continuation SET source_conflicts = ARRAY[import_conflict_key(id, $2)] WHERE id = $1', [continuation, emails.assistant]);
        assert.deepEqual(await chairAnswers('assistant', closed), chairAll(false));
        assert.deepEqual(await chairAnswers('lead', closed), chairAll(true));
        assert.deepEqual(await reviewerAnswers('reviewer', closed), reviewerAll(true));
    });
});
