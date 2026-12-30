import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import appModule from '../app.js';
import db from '../config/database.js';
import nativeAccess from '../services/nativeAccess.js';

// Independent check: the shared reviewer helper must answer exactly like the three reviewer routes.
test('requireReviewerAssignment is exactly as strict as the reviewer list, detail and file routes', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires disposable migrated PostgreSQL'
}, async t => {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' &&
        ((target.port === '55442' && target.pathname === '/confqual_trial') ||
            (target.port === '55439' && target.pathname === '/confqual_support_trial'));
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' &&
        target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || ci, 'Require a designated disposable database');

    const [workspace, lead, reviewer, author, draft] = Array.from({ length: 5 }, () => randomUUID());
    let email = 'reviewer@example.test';
    let account = reviewer;
    let server;
    t.after(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM workspace WHERE id = $1', [workspace]);
        await db.end();
    });
    const one = async (sql, params) => (await db.query(sql, params)).rows[0];
    await db.query('INSERT INTO workspace (id, owner_user_id, name) VALUES ($1, $2, $3)', [workspace, lead, `parity-${workspace}`]);
    await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [workspace, lead]);
    await db.query(`INSERT INTO conference_draft (id, workspace_id, lead_user_id, name, year)
        VALUES ($1, $2, $3, 'Parity', 2028)`, [draft, workspace, lead]);
    await db.query(`INSERT INTO draft_track_policy (draft_id, track, version, deadline, time_zone, template)
        VALUES ($1, 'research', 1, $2, 'UTC', $3), ($1, 'demos', 1, $2, 'UTC', $4)`,
    [draft, new Date(Date.now() + 3600000), { admission: 'open', form: 'blind_pdf', anonymous: true },
        { admission: 'invited', form: 'short_abstract', anonymous: false }]);
    await db.query(`INSERT INTO conference_publication (draft_id, workspace_id, name, year, research_version, demos_version)
        VALUES ($1, $2, 'Parity', 2028, 1, 1)`, [draft, workspace]);
    const invitation = await one(`INSERT INTO native_reviewer_invitation (draft_id, track, email, invited_by, expires_at, status, accepted_by, resolved_at)
        VALUES ($1, 'research', $2, $3, now() + interval '1 day', 'accepted', $4, now()) RETURNING id`, [draft, email, lead, reviewer]);
    const appointment = await one(`INSERT INTO native_reviewer_appointment (draft_id, track, reviewer_id, invitation_id)
        VALUES ($1, 'research', $2, $3) RETURNING id`, [draft, reviewer, invitation.id]);

    const app = appModule.createApp({
        authMiddleware(req, _res, next) {
            req.user = { sub: account, aal: 'aal2' };
            req.authUser = { id: account, email, email_confirmed_at: '2026-01-01' };
            next();
        },
        privilegedMfaMiddleware: (_req, _res, next) => next()
    });
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/conference-access/native-reviewers/${draft}/assignments`;

    const revise = (id, version, { authorEmail = 'author@example.test', coauthors = [], status = 'submitted' } = {}) => db.query(`
        INSERT INTO native_submission_revision (submission_id, version, request_id, request_hash, accepted_at, status,
            author_email, title, abstract, coauthors, file_id)
        SELECT $1, $2, $3, $4, clock_timestamp(), $5, $6, 'Synthetic', 'Synthetic', $7, f.id
        FROM native_submission_file f WHERE f.submission_id = $1`,
    [id, version, randomUUID(), 'a'.repeat(64), status, authorEmail, JSON.stringify(coauthors)]);
    async function assignedPaper(owner = author) {
        const id = randomUUID();
        await db.query(`INSERT INTO native_submission (id, draft_id, track, policy_version, author_id)
            VALUES ($1, $2, 'research', 1, $3)`, [id, draft, owner]);
        await db.query('INSERT INTO native_submission_file (submission_id, content) VALUES ($1, $2)', [id, Buffer.from('%PDF-1.4 synthetic')]);
        // The app always records the submitting account's own address.
        await revise(id, 1, owner === reviewer ? { authorEmail: 'reviewer-own@example.test' } : {});
        await db.query(`INSERT INTO native_review_assignment (draft_id, track, submission_id, appointment_id, assigned_by)
            VALUES ($1, 'research', $2, $3, $4)`, [draft, id, appointment.id, lead]);
        return id;
    }
    async function importedPaper(kind, importedEmail = email) {
        await db.query('DELETE FROM researcher WHERE workspace_id = $1', [workspace]);
        const id = await assignedPaper();
        const series = await one('INSERT INTO conference_series (workspace_id, name) VALUES ($1, $2) RETURNING id', [workspace, `Parity ${id}`]);
        const edition = await one('INSERT INTO edition (workspace_id, conference_id, year) VALUES ($1, $2, 2028) RETURNING id', [workspace, series.id]);
        const person = async address => (await one(`WITH r AS (INSERT INTO researcher (workspace_id, first_name, last_name, email)
            VALUES ($1, 'Synthetic', 'Person', $2) RETURNING id)
            INSERT INTO participant (workspace_id, researcher_id, edition_id) SELECT $1, id, $3 FROM r RETURNING id`,
        [workspace, address, edition.id])).id;
        const owner = await person(`owner-${id}@example.test`);
        const other = await person(importedEmail);
        const source = await one(`INSERT INTO paper (workspace_id, edition_id, external_submission_id, title)
            VALUES ($1, $2, 1, 'Imported') RETURNING id`, [workspace, edition.id]);
        for (const participant of kind === 'author' ? [owner, other] : [owner]) {
            await db.query('INSERT INTO paper_author_new (workspace_id, paper_id, participant_id) VALUES ($1, $2, $3)', [workspace, source.id, participant]);
        }
        if (kind === 'conflict') await db.query('INSERT INTO conflict (workspace_id, paper_id, participant_id) VALUES ($1, $2, $3)', [workspace, source.id, other]);
        if (kind === 'person_conflict') {
            await db.query('INSERT INTO author_participant (workspace_id, participant_id) VALUES ($1, $2)', [workspace, owner]);
            await db.query("INSERT INTO evaluator (workspace_id, participant_id, evaluator_role) VALUES ($1, $2, 'pc_member')", [workspace, other]);
            await db.query(`INSERT INTO person_conflict (workspace_id, edition_id, author_participant_id, evaluator_participant_id, declarant)
                VALUES ($1, $2, $3, $4, 'author')`, [workspace, edition.id, owner, other]);
        }
        const continuation = await one(`INSERT INTO native_import_continuation (draft_id, workspace_id, year, edition_id, paper_id, participant_id,
                title, track, nominated_email, nominated_by, expires_at, status, claimed_by, submission_id, claimed_at, linked_by, linked_at)
            VALUES ($1, $2, 2028, $3, $4, $5, 'Imported', 'research', 'author@example.test', $6, now(), 'linked', $7, $8, now(), $6, now())
            RETURNING id`, [draft, workspace, edition.id, source.id, owner, lead, author, id]);
        return { id, edition, source, other, continuation };
    }
    async function answers(id) {
        const listed = (await (await fetch(base)).json()).some(row => row.submission_id === id);
        const detail = (await fetch(`${base}/${id}`)).status === 200;
        const file = (await fetch(`${base}/${id}/file`)).status === 200;
        const helper = await db.withTransaction(client => nativeAccess.requireReviewerAssignment(client,
            { params: { draftId: draft, submissionId: id }, user: { sub: reviewer }, verifiedEmail: email }))
            .then(() => true, error => { assert.equal(error.statusCode, 404, error.stack); return false; });
        return { listed, detail, file, helper };
    }
    const chairBase = `${base.replace(/native-reviewers.*/, '')}native-chair/${draft}`;
    // `shared` is conflictSql, which the decision, discussion and assignment queries use.
    async function chairAnswers(id) {
        return {
            listed: (await (await fetch(`${chairBase}/submissions`)).json()).some(row => row.id === id),
            detail: (await fetch(`${chairBase}/submissions/${id}`)).status,
            file: (await fetch(`${chairBase}/submissions/${id}/revisions/1/file`)).status,
            shared: (await one(`SELECT ${nativeAccess.conflictSql('s')} AS conflicted FROM native_submission s WHERE s.id = $1`,
                [id, account, email])).conflicted
        };
    }
    const assign = id => fetch(`${chairBase}/reviewers/research/assignments`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ submissionId: id, appointmentId: appointment.id })
    });
    // The lead chair borrows the reviewer's address in some checks, and the app remembers it for good.
    const forgetLead = () => db.query('DELETE FROM native_chair_address WHERE draft_id = $1', [draft]);
    const all = value => ({ listed: value, detail: value, file: value, helper: value });

    const cases = {
        'no conflict': [true, () => assignedPaper()],
        'reviewer is the author account': [false, () => assignedPaper(reviewer)],
        'recorded conflict': [false, async () => {
            const id = await assignedPaper();
            await db.query('INSERT INTO native_submission_conflict (submission_id, account_id) VALUES ($1, $2)', [id, reviewer]);
            return id;
        }],
        'coauthor in an older version only': [false, async () => {
            const id = await assignedPaper();
            await revise(id, 2, { coauthors: [{ name: 'Reviewer', email }] });
            await revise(id, 3);
            return id;
        }],
        'author email in an older version only': [false, async () => {
            const id = await assignedPaper();
            await revise(id, 2, { authorEmail: email });
            await revise(id, 3);
            return id;
        }],
        'withdrawn': [false, async () => { const id = await assignedPaper(); await revise(id, 2, { status: 'withdrawn' }); return id; }],
        'revoked assignment': [false, async () => {
            const id = await assignedPaper();
            await db.query('UPDATE native_review_assignment SET revoked_at = now() WHERE submission_id = $1', [id]);
            return id;
        }],
        'imported, unrelated': [true, async () => (await importedPaper('conflict', 'someone@example.test')).id],
        'imported author': [false, async () => (await importedPaper('author')).id],
        'imported conflict': [false, async () => (await importedPaper('conflict', ' Reviewer@Example.test ')).id],
        'imported person conflict': [false, async () => (await importedPaper('person_conflict')).id],
        'import soft-deleted': [false, async () => {
            const { id, source } = await importedPaper('conflict', 'someone@example.test');
            await db.query('UPDATE paper SET is_deleted = true WHERE id = $1', [source.id]);
            return id;
        }],
        'import deleted': [false, async () => {
            const { id, edition } = await importedPaper('conflict', 'someone@example.test');
            await db.query('DELETE FROM edition WHERE id = $1', [edition.id]);
            return id;
        }]
    };
    for (const [name, [allowed, create]] of Object.entries(cases)) {
        await t.test(name, async () => assert.deepEqual(await answers(await create()), all(allowed)));
    }

    await t.test('a caller that forgot the verified email is refused, not treated as conflict-free', async () => {
        const id = await assignedPaper();
        await revise(id, 2, { coauthors: [{ name: 'Reviewer', email }] });
        await assert.rejects(db.withTransaction(client => nativeAccess.requireReviewerAssignment(client,
            { params: { draftId: draft, submissionId: id }, user: { sub: reviewer } })), { statusCode: 403 });
        await assert.rejects(nativeAccess.withNativeChair({ params: { draftId: draft }, user: { sub: lead } }, () => assert.fail('ran')),
            { statusCode: 403 });
    });
    await t.test('an operator-identified imported conflict blocks the named reviewer or chair', async () => {
        const { id, other, continuation } = await importedPaper('conflict', null);
        await db.query(`UPDATE native_import_continuation SET source_conflicts = array_replace(import_conflict_keys(id),
            'unknown:' || $2::int, import_conflict_key(id, $3)) WHERE id = $1`, [continuation.id, other, email]);
        assert.deepEqual(await answers(id), all(false));

        // The same record has to hide the paper from a chair it names, on every chair route.
        const named = email;
        try {
            account = lead;
            email = 'lead@example.test';
            assert.deepEqual(await chairAnswers(id), { listed: true, detail: 200, file: 200, shared: false });
            email = named;
            assert.deepEqual(await chairAnswers(id), { listed: false, detail: 404, file: 404, shared: true });
            assert.equal((await fetch(`${chairBase}/submissions/${id}/conflict`, { method: 'POST' })).status, 404);
            assert.equal((await assign(id)).status, 404);
        } finally { [email, account] = [named, reviewer]; await forgetLead(); }
    });
    await t.test('an imported conflict on another paper of the same edition does not block this one', async () => {
        const { id, edition, other } = await importedPaper('none');
        const elsewhere = await one(`INSERT INTO paper (workspace_id, edition_id, external_submission_id, title)
            VALUES ($1, $2, 2, 'Other') RETURNING id`, [workspace, edition.id]);
        await db.query('INSERT INTO conflict (workspace_id, paper_id, participant_id) VALUES ($1, $2, $3)', [workspace, elsewhere.id, other]);
        assert.deepEqual(await answers(id), all(true));
        const before = email;
        try {
            account = lead;
            assert.deepEqual(await chairAnswers(id), { listed: true, detail: 200, file: 200, shared: false });
        } finally { [email, account] = [before, reviewer]; await forgetLead(); }
    });
    await t.test('an unidentified imported conflict blocks every reviewer and chair until the person is identified', async () => {
        const { id, other, continuation } = await importedPaper('conflict', null);
        const chairSees = async () => {
            const before = email;
            [account, email] = [lead, 'lead@example.test'];
            try { return await chairAnswers(id); } finally { [account, email] = [reviewer, before]; }
        };
        assert.deepEqual(await answers(id), all(false));
        assert.deepEqual(await chairSees(), { listed: false, detail: 404, file: 404, shared: true });
        const identify = address => db.query(`UPDATE native_import_continuation SET source_conflicts = array_replace(import_conflict_keys(id),
            'unknown:' || $2::int, import_conflict_key(id, $3)) WHERE id = $1`, [continuation.id, other, address]);
        await identify('someone@example.test');
        assert.deepEqual(await answers(id), all(true));
        assert.deepEqual(await chairSees(), { listed: true, detail: 200, file: 200, shared: false });
        await identify(email);
        assert.deepEqual(await answers(id), all(false), 'the person named');
        assert.deepEqual(await chairSees(), { listed: true, detail: 200, file: 200, shared: false });
    });
    const listedUnderOldAddress = async () => {
        const id = await assignedPaper();
        await revise(id, 2, { coauthors: [{ name: 'Reviewer', email }] });
        const before = email;
        email = 'reviewer-new@example.test';
        try { return await answers(id); } finally { email = before; }
    };
    await t.test('the helper blocks a coauthor listed under the address the reviewer was invited with', async () =>
        assert.equal((await listedUnderOldAddress()).helper, false));
    await t.test('the reviewer routes do the same', async () =>
        assert.deepEqual(await listedUnderOldAddress(), all(false)));
    await t.test('assigning checks every address the reviewer accepted an invitation with', async () => {
        const later = 'reviewer-new@example.test';
        await db.query(`INSERT INTO native_reviewer_invitation (draft_id, track, email, invited_by, expires_at, status, accepted_by, resolved_at)
            VALUES ($1, 'demos', $2, $3, now() + interval '1 day', 'accepted', $4, now())`, [draft, later, lead, reviewer]);
        const id = await assignedPaper();
        await db.query('DELETE FROM native_review_assignment WHERE submission_id = $1', [id]);
        await revise(id, 2, { coauthors: [{ name: 'Reviewer', email: later }] });
        const before = email;
        try {
            [account, email] = [lead, 'lead@example.test'];
            const status = (await assign(id)).status;
            [account, email] = [reviewer, later];
            assert.deepEqual(await answers(id), all(false), 'reading is refused either way');
            assert.equal(status, 409);
        } finally { [email, account] = [before, reviewer]; }
    });
    await t.test('every address an account accepted an invitation with in this conference counts as its own', async () => {
        const accept = (table, address, account, status, draftId = draft) => db.query(`INSERT INTO ${table}
            (draft_id, ${table === 'native_reviewer_invitation' ? 'track, ' : ''}email, invited_by, expires_at, status, accepted_by, resolved_at)
            VALUES ($1, ${table === 'native_reviewer_invitation' ? "'demos', " : ''}$2, $3, now() + interval '1 day', $5, $4, now())`,
        [draftId, address, lead, account, status]);
        const listing = async address => {
            const id = await assignedPaper();
            await revise(id, 2, { coauthors: [{ name: 'Listed', email: address }] });
            return id;
        };
        // An earlier invitation the reviewer accepted, revoked since, and one as chair.
        await accept('native_reviewer_invitation', 'reviewer-older@example.test', reviewer, 'revoked');
        await accept('native_chair_invitation', 'reviewer-chair@example.test', reviewer, 'revoked');
        for (const address of ['reviewer-older@example.test', 'reviewer-chair@example.test']) {
            assert.deepEqual(await answers(await listing(address)), all(false), address);
            const before = email;
            email = 'reviewer-now@example.test';
            try {
                assert.deepEqual(await answers(await listing(address)), all(false), `${address} after another change`);
                assert.deepEqual(await answers((await importedPaper('conflict', address)).id), all(false), `imported ${address}`);
            } finally { email = before; }
        }

        // An assisting chair invited as one address whose account now has another.
        const assistant = randomUUID();
        await accept('native_chair_invitation', 'assistant@example.test', assistant, 'accepted');
        const chairSees = async id => {
            const before = email;
            [account, email] = [assistant, 'assistant-now@example.test'];
            try { return await chairAnswers(id); } finally { [account, email] = [reviewer, before]; }
        };
        const hidden = { listed: false, detail: 404, file: 404, shared: true };
        assert.deepEqual(await chairSees(await listing('assistant@example.test')), hidden);
        assert.deepEqual(await chairSees((await importedPaper('author', 'assistant@example.test')).id), hidden);

        // Someone else's address, or the same account's address in another conference, does not count.
        const other = randomUUID();
        await db.query(`INSERT INTO conference_draft (id, workspace_id, lead_user_id, name, year) VALUES ($1, $2, $3, 'Other', 2029)`,
            [other, workspace, lead]);
        await db.query(`INSERT INTO draft_track_policy (draft_id, track, version, deadline, time_zone, template)
            SELECT $1, track, version, deadline, time_zone, template FROM draft_track_policy WHERE draft_id = $2`, [other, draft]);
        await db.query(`INSERT INTO conference_publication (draft_id, workspace_id, name, year, research_version, demos_version)
            VALUES ($1, $2, 'Other', 2029, 1, 1)`, [other, workspace]);
        await accept('native_reviewer_invitation', 'elsewhere@example.test', reviewer, 'accepted', other);
        await accept('native_chair_invitation', 'elsewhere@example.test', assistant, 'accepted', other);
        for (const address of ['elsewhere@example.test', 'nobody@example.test']) {
            const id = await listing(address);
            assert.deepEqual(await answers(id), all(true), address);
            assert.deepEqual(await chairSees(id), { listed: true, detail: 200, file: 404, shared: false }, address);
        }
        assert.deepEqual(await answers(await listing('assistant@example.test')), all(true), "another account's address");
    });
    await t.test('a revoked appointment and a lost lead end access everywhere', async () => {
        const id = await assignedPaper();
        assert.deepEqual(await answers(id), all(true));
        await db.query("UPDATE workspace_member SET role = 'viewer' WHERE workspace_id = $1", [workspace]);
        assert.deepEqual(await answers(id), all(false));
        await db.query("UPDATE workspace_member SET role = 'admin' WHERE workspace_id = $1", [workspace]);
        await db.query('UPDATE native_reviewer_appointment SET revoked_at = now() WHERE id = $1', [appointment.id]);
        assert.deepEqual(await answers(id), all(false));
    });
});
