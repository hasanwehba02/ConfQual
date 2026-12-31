import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import http from 'node:http';
import db from '../config/database.js';
import auth from '../middleware/auth.js';
import appModule from '../app.js';

test('native reviews: drafts, submission, deadlines, conflicts, and chair access', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires disposable migrated PostgreSQL'
}, async t => {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' &&
        ((target.port === '55442' && target.pathname === '/confqual_trial') ||
            (target.port === '55439' && target.pathname === '/confqual_support_trial'));
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' &&
        target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || ci, 'Require a designated disposable database');

    const workspace = randomUUID();
    const draft = randomUUID();
    const sibling = randomUUID();
    const factor = randomUUID();
    const names = ['chair', 'assistant', 'author', 'reviewer', 'second', 'outsider'];
    const actors = Object.fromEntries(names.map(name => [name, randomUUID()]));
    const emails = Object.fromEntries(names.map(name => [name, `${name}@example.test`]));
    let server;
    t.after(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM workspace WHERE id = $1', [workspace]);
        await db.end();
    });

    await db.query('INSERT INTO workspace (id, owner_user_id, name) VALUES ($1, $2, $3)', [workspace, actors.chair, `review-${workspace}`]);
    await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [workspace, actors.chair]);
    for (const [id, name, year] of [[draft, 'Review test', 2028], [sibling, 'Sibling review test', 2029]]) {
        await db.query(`INSERT INTO conference_draft (id, workspace_id, lead_user_id, name, year)
            VALUES ($1, $2, $3, $4, $5)`, [id, workspace, actors.chair, name, year]);
        await db.query(`INSERT INTO draft_track_policy (draft_id, track, version, deadline, time_zone, template)
            VALUES ($1, 'research', 1, clock_timestamp() + INTERVAL '1 hour', 'UTC', $2),
                ($1, 'demos', 1, clock_timestamp() + INTERVAL '2 hours', 'UTC', $3)`,
        [id, { admission: 'open', form: 'blind_pdf', anonymous: true }, { admission: 'invited', form: 'short_abstract', anonymous: false }]);
        await db.query(`INSERT INTO conference_publication (draft_id, workspace_id, name, year, research_version, demos_version)
            VALUES ($1, $2, $3, $4, 1, 1)`, [id, workspace, name, year]);
    }

    const app = appModule.createApp({
        authMiddleware(req, res, next) {
            const actor = req.get('authorization')?.slice('Bearer '.length);
            if (!actors[actor]) return res.status(401).end();
            const aal2 = req.get('x-mfa') === 'true';
            req.user = { sub: actors[actor], session_id: randomUUID(), aal: aal2 ? 'aal2' : 'aal1',
                amr: aal2 ? [{ method: 'totp' }] : [], app_metadata: { confqual_access_approved: true } };
            req.authUser = { id: actors[actor], email: emails[actor], email_confirmed_at: '2026-01-01',
                app_metadata: { confqual_access_approved: true, confqual_approved_totp_factor_id: factor } };
            next();
        },
        privilegedMfaMiddleware: auth.createPrivilegedMfaMiddleware(async () => factor, async () => factor)
    });
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/conference-access`;
    const call = async (actor, method, url, body, { mfa = true } = {}) => {
        const response = await fetch(base + url, { method,
            headers: { Authorization: `Bearer ${actor}`, 'x-mfa': String(mfa), ...(body ? { 'Content-Type': 'application/json' } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {}) });
        const text = await response.text();
        return { status: response.status, data: response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text };
    };

    const addRevision = (paper, version, { status = 'submitted', coauthors = [] } = {}) => db.query(`INSERT INTO native_submission_revision
        (submission_id, version, request_id, request_hash, accepted_at, status, author_email, title, abstract, coauthors, file_id)
        VALUES ($1, $2, $3, $4, clock_timestamp(), $5, $6, 'Synthetic paper', 'Synthetic abstract', $7,
            (SELECT id FROM native_submission_file WHERE submission_id = $1))`,
    [paper, version, randomUUID(), 'a'.repeat(64), status, emails.author, JSON.stringify(coauthors)]);
    const addPaper = async (draftId = draft) => {
        const id = randomUUID();
        await db.query(`INSERT INTO native_submission (id, draft_id, track, policy_version, author_id)
            VALUES ($1, $2, 'research', 1, $3)`, [id, draftId, actors.author]);
        await db.query('INSERT INTO native_submission_file (submission_id, content) VALUES ($1, $2)', [id, Buffer.from('%PDF-1.4 synthetic')]);
        await addRevision(id, 1);
        return id;
    };
    const appoint = async (actor, draftId = draft, track = 'research') => {
        const invited = await call('chair', 'POST', `/drafts/${draftId}/reviewer-invitations`, { track, email: emails[actor] });
        assert.equal(invited.status, 201);
        assert.equal((await call(actor, 'POST', `/native-reviewers/invitations/${invited.data.id}/accept`)).status, 204);
        const { data } = await call(actor, 'GET', '/native-reviewers/invitations');
        return data.find(row => row.id === invited.data.id).appointment_id;
    };
    const assign = async (submissionId, appointmentId, draftId = draft) => {
        const { status, data } = await call('chair', 'POST', `/native-chair/${draftId}/reviewers/research/assignments`, { submissionId, appointmentId });
        assert.equal(status, 201, JSON.stringify(data));
        return data.id;
    };
    const appointments = { reviewer: await appoint('reviewer'), second: await appoint('second') };
    const assignedPath = (paper, draftId = draft) => `/native-reviewers/${draftId}/assignments/${paper}`;

    await t.test('a reviewer listed as a coauthor under their invited email loses access after an email change', async () => {
        const paper = await addPaper();
        await assign(paper, appointments.reviewer);
        const read = async () => {
            const list = await call('reviewer', 'GET', `/native-reviewers/${draft}/assignments`);
            return [list.data.some(row => row.submission_id === paper), (await call('reviewer', 'GET', assignedPath(paper))).status,
                (await call('reviewer', 'GET', `${assignedPath(paper)}/file`)).status];
        };
        emails.reviewer = 'renamed@example.test';
        assert.deepEqual(await read(), [true, 200, 200], 'changing the email alone keeps access');
        await addRevision(paper, 2, { coauthors: [{ name: 'Reviewer', email: 'reviewer@example.test' }] });
        assert.deepEqual(await read(), [false, 404, 404]);
        emails.reviewer = 'reviewer@example.test';
    });

    await t.test('assigning checks every address the reviewer accepted an invitation with', async () => {
        const paper = await addPaper();
        await addRevision(paper, 2, { coauthors: [{ name: 'Second', email: 'second-other@example.test' }] });
        emails.second = 'second-other@example.test';
        await appoint('second', draft, 'demos');
        emails.second = 'second@example.test';
        const { status } = await call('chair', 'POST', `/native-chair/${draft}/reviewers/research/assignments`,
            { submissionId: paper, appointmentId: appointments.second });
        assert.equal(status, 409);
    });

    const reviewPath = (paper, draftId = draft) => `${assignedPath(paper, draftId)}/review`;
    const answers = { recommendation: 2, confidence: 4, comments_to_authors: 'Clear and useful.', comments_to_chairs: 'SECRET-TO-CHAIRS' };
    const save = (actor, paper, draftVersion, change = {}, options) =>
        call(actor, 'PUT', reviewPath(paper), { draftVersion, answers: { ...answers, ...change } }, options);
    const submit = (actor, paper, draftVersion, { requestId = randomUUID(), submissionVersion = 1, ...change } = {}) =>
        call(actor, 'POST', reviewPath(paper), { requestId, draftVersion, submissionVersion, answers: { ...answers, ...change } });
    const setDeadline = offset => db.query(`INSERT INTO native_review_deadline (draft_id, track, deadline, set_by)
        VALUES ($1, 'research', clock_timestamp() + $2::interval, $3)
        ON CONFLICT (draft_id, track) DO UPDATE SET deadline = EXCLUDED.deadline`, [draft, offset, actors.chair]);
    const main = await addPaper();
    const mainAssignment = await assign(main, appointments.reviewer);
    await assign(main, appointments.second);
    const chairReviews = (paper, actor = 'chair', draftId = draft) => call(actor, 'GET', `/native-chair/${draftId}/submissions/${paper}/reviews`);

    await t.test('a draft may be incomplete, survives a reload, and stays private to its reviewer', async () => {
        const empty = await call('reviewer', 'GET', reviewPath(main));
        assert.deepEqual([empty.status, empty.data.draft, empty.data.draft_version, empty.data.history, empty.data.open, empty.data.deadline],
            [200, null, 0, [], true, null]);
        assert.equal(empty.data.form.version, 2);
        const saved = await call('reviewer', 'PUT', reviewPath(main), { draftVersion: 0, answers: { comments_to_authors: 'DRAFT-TEXT' } });
        assert.deepEqual([saved.status, saved.data.draft_version], [200, 1]);
        const reloaded = await call('reviewer', 'GET', reviewPath(main));
        assert.deepEqual(reloaded.data.draft, { recommendation: null, confidence: null, comments_to_authors: 'DRAFT-TEXT', comments_to_chairs: '', ai_use: '' });

        const others = [await call('second', 'GET', reviewPath(main)), await chairReviews(main),
            await call('chair', 'GET', `/native-chair/${draft}/reviewers/research/assignments`),
            await call('second', 'GET', `/native-reviewers/${draft}/assignments`)];
        for (const { status, data } of others) {
            assert.equal(status, 200);
            assert.doesNotMatch(JSON.stringify(data), /DRAFT-TEXT|draft_version":1/);
        }
        assert.equal((await call('chair', 'GET', reviewPath(main))).status, 404, 'a chair has no route to a draft');
    });

    await t.test('every review call needs MFA and the caller\'s own assignment in that conference', async () => {
        assert.equal((await call('reviewer', 'GET', reviewPath(main), undefined, { mfa: false })).status, 403);
        assert.equal((await save('reviewer', main, 1, {}, { mfa: false })).status, 403);
        const elsewhere = await addPaper(sibling);
        for (const path of [reviewPath(main, sibling), reviewPath(elsewhere), reviewPath(elsewhere, sibling), reviewPath(randomUUID()), reviewPath('x')]) {
            assert.equal((await call('reviewer', 'GET', path)).status, 404);
            assert.equal((await call('reviewer', 'PUT', path, { draftVersion: 0, answers })).status, 404);
            assert.equal((await call('reviewer', 'POST', path, { requestId: randomUUID(), draftVersion: 0, submissionVersion: 1, answers })).status, 404);
        }
        for (const actor of ['outsider', 'author']) assert.equal((await save(actor, main, 0)).status, 404);
    });

    await t.test('concurrent saves keep one draft and refuse the other', async () => {
        const results = await Promise.all([save('reviewer', main, 1, { comments_to_authors: 'Tab one' }),
            save('reviewer', main, 1, { comments_to_authors: 'Tab two' })]);
        assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
        const winner = results[0].status === 200 ? 'Tab one' : 'Tab two';
        const { data } = await call('reviewer', 'GET', reviewPath(main));
        assert.deepEqual([data.draft.comments_to_authors, data.draft_version], [winner, 2]);
        const repeat = await save('reviewer', main, 1, { comments_to_authors: winner });
        assert.deepEqual([repeat.status, repeat.data.draft_version], [200, 2], 'repeating a save whose response was lost is safe');
        assert.equal((await submit('reviewer', main, 1)).status, 409, 'a stale window cannot submit either');
    });

    await t.test('submission validates every field', async () => {
        for (const change of [{ recommendation: null }, { recommendation: 4 }, { recommendation: '2' }, { confidence: 0 }, { confidence: 2.5 },
            { comments_to_authors: '  ' }, { comments_to_authors: 'x'.repeat(20001) }, { comments_to_chairs: 'a\0b' }, { extra: 1 }]) {
            assert.equal((await submit('reviewer', main, 2, change)).status, 400, JSON.stringify(change).slice(0, 60));
        }
        assert.equal((await save('reviewer', main, 2, { recommendation: 9 })).status, 400);
        assert.equal((await db.query('SELECT 1 FROM native_review_revision')).rowCount, 0);
    });

    await t.test('a submission is safe to retry and a revision adds a version', async () => {
        const requestId = randomUUID();
        const [first, retry] = await Promise.all([submit('reviewer', main, 2, { requestId }), submit('reviewer', main, 2, { requestId })]);
        assert.deepEqual([first.status, retry.status].sort(), [200, 201]);
        assert.deepEqual(first.data, retry.data);
        assert.equal((await submit('reviewer', main, 2, { requestId, recommendation: -1 })).status, 409);
        assert.equal((await call('reviewer', 'GET', reviewPath(main))).data.draft, null, 'submitting clears the draft');
        assert.equal((await save('reviewer', main, 2)).status, 409, 'a save sent before the submission cannot land after it');

        // A submitted review can change only while the discussion of its track is open.
        await db.query(`INSERT INTO native_stage_window (draft_id, track, stage, version, opens_at, closes_at, set_by)
            VALUES ($1, 'research', 'discussion', 1, now() - INTERVAL '1 hour', now() + INTERVAL '1 hour', $2)`, [draft, actors.chair]);
        assert.equal((await save('reviewer', main, 3, { recommendation: 3 })).status, 200);
        assert.equal((await submit('reviewer', main, 4, { recommendation: 3 })).data.version, 2);
        const { data } = await call('reviewer', 'GET', reviewPath(main));
        assert.deepEqual(data.history.map(row => [row.version, row.recommendation, row.form_version, row.submission_version]), [[2, 3, 2, 1], [1, 2, 2, 1]]);

        // A draft and a review written on the form before the last question was added keep their answers.
        const old = { recommendation: 1, confidence: 3, comments_to_authors: 'OLD-FORM', comments_to_chairs: '' };
        await db.query("UPDATE native_review_revision SET form_version = 1 WHERE version = 1 AND review_id IN (SELECT review_id FROM native_submitted_review WHERE submission_id = $1)", [main]);
        const { rows: [review] } = await db.query(`UPDATE native_review SET draft = $2, draft_saved_at = now()
            WHERE id IN (SELECT review_id FROM native_submitted_review WHERE submission_id = $1) RETURNING id`, [main, old]);
        const kept = (await call('reviewer', 'GET', reviewPath(main))).data;
        assert.deepEqual([kept.draft, kept.history[1].form_version, kept.history[1].comments_to_authors, kept.history[1].ai_use], [old, 1, answers.comments_to_authors, '']);
        await db.query('UPDATE native_review SET draft = NULL, draft_saved_at = NULL WHERE id = $1', [review.id]);
    });

    await t.test('chairs read submitted reviews and reviewers never read each other\'s', async () => {
        const { status, data } = await chairReviews(main);
        assert.equal(status, 200);
        assert.deepEqual(data.map(row => [row.email, row.version, row.recommendation, row.comments_to_chairs, row.assignment_ended]),
            [['reviewer@example.test', 2, 3, 'SECRET-TO-CHAIRS', false]]);
        const list = (await call('chair', 'GET', `/native-chair/${draft}/reviewers/research/assignments`)).data.filter(row => row.submission_id === main);
        assert.deepEqual(list.map(row => [row.email, row.review_version, row.overdue]), [['reviewer@example.test', 2, false], ['second@example.test', null, false]]);
        const second = await call('second', 'GET', reviewPath(main));
        assert.deepEqual([second.data.history, second.data.draft], [[], null]);
        for (const actor of ['reviewer', 'second', 'author', 'outsider']) assert.equal((await chairReviews(main, actor)).status, 404);
        assert.equal((await chairReviews(main, 'chair', sibling)).status, 404);
        assert.equal((await call('chair', 'GET', `/native-chair/${draft}/submissions/${main}/reviews`, undefined, { mfa: false })).status, 403);
    });

    await t.test('the server clock enforces the deadline, and a chair can extend it', async () => {
        const deadlines = `/native-chair/${draft}/review-deadlines`;
        const at = offset => new Date(Date.now() + offset).toISOString();
        assert.equal((await call('reviewer', 'PUT', `${deadlines}/research`, { deadline: at(60000) })).status, 404);
        assert.equal((await call('chair', 'PUT', `${deadlines}/research`, { deadline: at(60000) }, { mfa: false })).status, 403);
        for (const deadline of [at(-1000), 'soon', '2030-01-01']) {
            assert.equal((await call('chair', 'PUT', `${deadlines}/research`, { deadline })).status, 400);
        }
        assert.equal((await call('chair', 'PUT', `${deadlines}/other`, { deadline: at(60000) })).status, 404);
        const extension = `/native-chair/${draft}/review-assignments/${mainAssignment}/extension`;
        assert.equal((await call('chair', 'PUT', extension, { until: at(60000) })).status, 409, 'there is nothing to extend yet');
        assert.equal((await call('chair', 'PUT', `${deadlines}/research`, { deadline: at(60000) })).status, 200);
        assert.deepEqual((await call('chair', 'GET', deadlines)).data.map(row => row.track), ['research']);

        // A submission that waits past the deadline is refused: the clock is read after the wait.
        const holder = await db.connect();
        try {
            await holder.query('BEGIN');
            await holder.query('SELECT 1 FROM native_review WHERE assignment_id = $1 FOR UPDATE', [mainAssignment]);
            await setDeadline('300 milliseconds');
            const waiting = submit('reviewer', main, 5);
            await new Promise(resolve => setTimeout(resolve, 600));
            await holder.query('COMMIT');
            assert.equal((await waiting).status, 403);
        } finally {
            holder.release();
        }
        const closed = await call('reviewer', 'GET', reviewPath(main));
        assert.deepEqual([closed.data.open, closed.data.history.length], [false, 2]);
        assert.equal((await save('reviewer', main, 5, { comments_to_authors: 'Late text' })).status, 200, 'late text is kept');
        const waitingOn = (await call('second', 'GET', `/native-reviewers/${draft}/assignments`)).data.find(row => row.submission_id === main);
        assert.equal(waitingOn.overdue, true);

        assert.equal((await call('reviewer', 'PUT', extension, { until: at(60000) })).status, 404);
        assert.equal((await call('chair', 'PUT', extension, { until: at(-60000) })).status, 400);
        assert.equal((await call('chair', 'PUT', extension, { until: at(60000) })).data.open, true);
        assert.equal((await submit('second', main, 0)).status, 403, 'extra time is for one reviewer only');
        assert.equal((await submit('reviewer', main, 6)).data.version, 3);
        await db.query('DELETE FROM native_review_deadline WHERE draft_id = $1', [draft]);
        await db.query('UPDATE native_review_assignment SET extended_until = NULL WHERE id = $1', [mainAssignment]);
    });

    await t.test('a retry after the deadline still returns the first receipt', async () => {
        const paper = await addPaper();
        await assign(paper, appointments.reviewer);
        const requestId = randomUUID();
        const first = await submit('reviewer', paper, 0, { requestId });
        await setDeadline('-1 second');
        const retry = await submit('reviewer', paper, 0, { requestId });
        assert.deepEqual([first.status, retry.status, retry.data], [201, 200, first.data]);
        await db.query('DELETE FROM native_review_deadline WHERE draft_id = $1', [draft]);
    });

    await t.test('a review of an outdated paper version is refused', async () => {
        const paper = await addPaper();
        await assign(paper, appointments.reviewer);
        await addRevision(paper, 2);
        assert.equal((await submit('reviewer', paper, 0)).status, 409);
        assert.equal((await submit('reviewer', paper, 0, { submissionVersion: 2 })).status, 201);
    });

    await t.test('revocation, a new conflict, or withdrawal stops reads and writes and keeps the review', async () => {
        const denied = async paper => [(await call('reviewer', 'GET', reviewPath(paper))).status,
            (await save('reviewer', paper, 1)).status, (await submit('reviewer', paper, 1)).status];
        const reviewed = async () => {
            const paper = await addPaper();
            const assignment = await assign(paper, appointments.reviewer);
            assert.equal((await submit('reviewer', paper, 0)).status, 201);
            return { paper, assignment };
        };
        const kept = async paper => (await db.query(`SELECT reviewer_id, version FROM native_submitted_review WHERE submission_id = $1`, [paper])).rows;
        const attributed = [{ reviewer_id: actors.reviewer, version: 1 }];

        const revoked = await reviewed();
        assert.equal((await call('chair', 'DELETE', `/native-chair/${draft}/review-assignments/${revoked.assignment}`)).status, 204);
        assert.deepEqual(await denied(revoked.paper), [404, 404, 404]);
        assert.deepEqual((await chairReviews(revoked.paper)).data.map(row => [row.email, row.assignment_ended]), [['reviewer@example.test', true]]);

        const conflicted = await reviewed();
        await db.query('INSERT INTO native_submission_conflict (submission_id, account_id) VALUES ($1, $2)', [conflicted.paper, actors.reviewer]);
        assert.deepEqual(await denied(conflicted.paper), [404, 404, 404]);
        const status = (await call('chair', 'GET', `/native-chair/${draft}/reviewers/research/assignments`)).data;
        assert.equal(status.find(row => row.submission_id === conflicted.paper).reviewer_conflicted, true);
        assert.equal(status.find(row => row.submission_id === main).reviewer_conflicted, false);

        const withdrawn = await reviewed();
        await addRevision(withdrawn.paper, 2, { status: 'withdrawn' });
        assert.deepEqual(await denied(withdrawn.paper), [404, 404, 404]);
        assert.equal((await chairReviews(withdrawn.paper)).status, 404);
        const active = (await call('chair', 'GET', `/native-chair/${draft}/reviewers/research/assignments`)).data;
        assert.equal(active.some(row => row.submission_id === withdrawn.paper), false, 'a withdrawn paper leaves the active list');
        for (const { paper } of [revoked, conflicted, withdrawn]) assert.deepEqual(await kept(paper), attributed);

        // Assigning the same reviewer again returns their history and starts a new review record.
        await assign(revoked.paper, appointments.reviewer);
        const again = await call('reviewer', 'GET', reviewPath(revoked.paper));
        assert.deepEqual(again.data.history.map(row => row.current_assignment), [false]);
        assert.equal(again.data.draft_version, 0);
    });

    await t.test('a conflicted chair, or one still reviewing the paper, cannot read its reviews', async () => {
        // Assigned before becoming a chair: a chair who could already read the reviews cannot be assigned.
        await assign(main, await appoint('assistant'));
        const invited = await call('chair', 'POST', `/drafts/${draft}/chair-invitations`, { email: emails.assistant });
        assert.equal((await call('assistant', 'POST', `/native-chair/invitations/${invited.data.id}/accept`)).status, 204);
        assert.equal((await chairReviews(main, 'assistant')).status, 403);
        assert.equal((await submit('assistant', main, 0)).status, 201);
        assert.equal((await chairReviews(main, 'assistant')).status, 200);
        await db.query('INSERT INTO native_submission_conflict (submission_id, account_id) VALUES ($1, $2)', [main, actors.assistant]);
        assert.equal((await chairReviews(main, 'assistant')).status, 404);
        assert.equal((await call('assistant', 'PUT', `/native-chair/${draft}/review-assignments/${mainAssignment}/extension`,
            { until: new Date(Date.now() + 60000).toISOString() })).status, 404);
    });

    const profile = (actor, body, track = 'research') => call(actor, 'PUT', `/native-reviewers/${draft}/profile/${track}`, body);
    const openProfile = { available: true, capacity: null, expertise: '' };
    const tryAssign = async (submissionId, appointmentId) => (await call('chair', 'POST',
        `/native-chair/${draft}/reviewers/research/assignments`, { submissionId, appointmentId })).status;
    const options = (paper, actor = 'chair') => call(actor, 'GET', `/native-chair/${draft}/submissions/${paper}/reviewer-options`);

    await t.test('a reviewer declares a conflict and loses access; a possible one waits for a chair', async () => {
        const [certain, unsure] = [await addPaper(), await addPaper()];
        const assignment = await assign(certain, appointments.reviewer);
        const unsureAssignment = await assign(unsure, appointments.reviewer);
        const declare = (actor, paper, body) => call(actor, 'POST', `${assignedPath(paper)}/conflict`, body);
        assert.equal((await declare('outsider', certain, { certain: true })).status, 404);
        assert.equal((await submit('reviewer', certain, 0)).status, 201);
        assert.equal((await declare('reviewer', certain, { certain: true })).status, 204);
        assert.equal((await call('reviewer', 'GET', assignedPath(certain))).status, 404);
        assert.equal((await chairReviews(certain)).data.length, 1);
        await call('chair', 'DELETE', `/native-chair/${draft}/review-assignments/${assignment}`);
        assert.equal(await tryAssign(certain, appointments.reviewer), 409);

        assert.equal((await declare('reviewer', unsure, { certain: false, reason: ' ' })).status, 400);
        assert.equal((await declare('reviewer', unsure, { certain: false, reason: 'We share a grant.' })).status, 204);
        assert.equal((await declare('reviewer', unsure, { certain: false, reason: 'Again' })).status, 409);
        assert.equal((await call('reviewer', 'GET', assignedPath(unsure))).status, 200, 'a report is not a finding');
        await call('chair', 'DELETE', `/native-chair/${draft}/review-assignments/${unsureAssignment}`);
        assert.equal(await tryAssign(unsure, appointments.reviewer), 409, 'an open report blocks a new assignment');

        const [report] = (await options(unsure)).data.possible_conflicts;
        assert.deepEqual([report.email, report.reason, report.resolution], ['reviewer@example.test', 'We share a grant.', null]);
        const resolve = (actor, resolution, id = report.id, draftId = draft) =>
            call(actor, 'POST', `/native-chair/${draftId}/possible-conflicts/${id}/resolve`, { resolution });
        assert.equal((await resolve('reviewer', 'dismissed')).status, 404);
        assert.equal((await resolve('chair', 'dismissed', report.id, sibling)).status, 404);
        assert.equal((await resolve('chair', 'maybe')).status, 400);
        assert.equal((await resolve('chair', 'dismissed')).status, 204);
        assert.equal((await resolve('chair', 'confirmed')).status, 404, 'a decision is final');
        await assign(unsure, appointments.reviewer);
        assert.equal((await declare('reviewer', unsure, { certain: false, reason: 'New facts.' })).status, 204);
        const second = (await options(unsure)).data.possible_conflicts.at(-1);
        assert.equal((await resolve('chair', 'confirmed', second.id)).status, 204);
        assert.equal((await call('reviewer', 'GET', assignedPath(unsure))).status, 404);
        const { rows } = await db.query('SELECT resolution, resolved_by FROM native_possible_conflict WHERE submission_id = $1 ORDER BY raised_at', [unsure]);
        assert.deepEqual(rows, [{ resolution: 'dismissed', resolved_by: actors.chair }, { resolution: 'confirmed', resolved_by: actors.chair }]);
    });

    await t.test('manual assignment honours availability and capacity, also under concurrency', async () => {
        const papers = [await addPaper(), await addPaper(), await addPaper()];
        const held = (await db.query(`SELECT count(*)::int AS n FROM native_review_assignment a WHERE appointment_id = $1 AND revoked_at IS NULL
            AND (SELECT status FROM native_submission_revision WHERE submission_id = a.submission_id ORDER BY version DESC LIMIT 1) = 'submitted'`,
        [appointments.reviewer])).rows[0].n;
        assert.equal((await profile('reviewer', { ...openProfile, capacity: 101 })).status, 400);
        assert.equal((await profile('outsider', openProfile)).status, 404);
        assert.equal((await profile('reviewer', { ...openProfile, available: false })).status, 200);
        assert.equal(await tryAssign(papers[0], appointments.reviewer), 409);
        assert.equal((await profile('reviewer', { ...openProfile, capacity: held + 1 })).status, 200);
        const results = await Promise.all(papers.slice(0, 2).map(paper => tryAssign(paper, appointments.reviewer)));
        assert.deepEqual(results.sort(), [201, 409], 'two assignments cannot both take the last place');
        assert.equal((await profile('reviewer', { ...openProfile, capacity: 0 })).status, 200);
        assert.equal((await call('reviewer', 'GET', assignedPath(main))).status, 200, 'lowering capacity keeps current papers');
        await profile('reviewer', openProfile);
        assert.equal(await tryAssign(papers[2], appointments.reviewer), 201);
    });

    await t.test('bids need open bidding, skip conflicts, and reach chairs only', async () => {
        const [paper, hidden] = [await addPaper(), await addPaper()];
        await db.query('INSERT INTO native_submission_conflict (submission_id, account_id) VALUES ($1, $2)', [hidden, actors.second]);
        const bidsPath = `/native-reviewers/${draft}/bids/research`;
        const toggle = (actor, method) => call(actor, method, `/native-chair/${draft}/bidding/research`);
        assert.deepEqual((await call('second', 'GET', bidsPath)).data, [], 'closed until a chair opens it');
        assert.equal((await call('second', 'PUT', `${bidsPath}/${paper}`, { bid: 'want' })).status, 404);
        assert.equal((await toggle('second', 'PUT')).status, 404);
        assert.equal((await toggle('chair', 'PUT')).status, 204);
        const listed = (await call('second', 'GET', bidsPath)).data;
        assert.deepEqual(Object.keys(listed[0]).sort(), ['abstract', 'bid', 'submission_id', 'title']);
        assert.deepEqual([listed.some(row => row.submission_id === paper), listed.some(row => row.submission_id === hidden)], [true, false]);
        assert.equal((await call('outsider', 'GET', bidsPath)).status, 404);
        assert.equal((await call('second', 'PUT', `${bidsPath}/${paper}`, { bid: 'love' })).status, 400);
        assert.equal((await call('second', 'PUT', `${bidsPath}/${hidden}`, { bid: 'want' })).status, 404);
        assert.equal((await call('second', 'PUT', `${bidsPath}/${paper}`, { bid: 'want' })).status, 204);
        await profile('second', { ...openProfile, capacity: 7, expertise: 'Consensus' });
        const { status, data } = await options(paper);
        assert.equal(status, 200);
        const row = data.reviewers.find(entry => entry.email === emails.second);
        assert.deepEqual([row.bid, row.expertise, row.accepting, 'capacity' in row], ['want', 'Consensus', true, false]);
        for (const actor of ['reviewer', 'second', 'author']) assert.equal((await options(paper, actor)).status, 404);
        assert.equal((await call('reviewer', 'GET', bidsPath)).data.find(entry => entry.submission_id === paper).bid, null);
        // A new account email does not reveal a paper that names the address of the accepted invitation.
        const named = await addPaper();
        const invited = emails.second;
        await db.query("UPDATE native_submission_revision SET coauthors = jsonb_build_array(jsonb_build_object('name', 'Second', 'email', $2::text)) WHERE submission_id = $1", [named, invited]);
        try {
            emails.second = 'changed-address@example.test';
            const after = (await call('second', 'GET', bidsPath)).data;
            assert.deepEqual([after.some(entry => entry.submission_id === paper), after.some(entry => entry.submission_id === named)], [true, false]);
            assert.equal((await call('second', 'PUT', `${bidsPath}/${named}`, { bid: 'want' })).status, 404);
        } finally {
            emails.second = invited;
        }
        assert.equal((await toggle('chair', 'DELETE')).status, 204);
        assert.deepEqual((await call('second', 'GET', bidsPath)).data, []);
    });

    await t.test('a chair cannot infer an assignment on a paper hidden from them', async () => {
        const [open, hidden] = [await addPaper(), await addPaper()];
        await db.query('INSERT INTO native_submission_conflict (submission_id, account_id) VALUES ($1, $2)', [hidden, actors.assistant]);
        const count = async () => (await options(open, 'assistant')).data.reviewers.find(row => row.email === emails.second).papers;
        const before = await count();
        await assign(hidden, appointments.second);
        assert.equal(await count(), before);
        assert.equal((await options(hidden, 'assistant')).status, 404);
    });

    await t.test('a reviewer is reminded once for each deadline', async () => {
        const paper = await addPaper();
        const assignment = await assign(paper, appointments.second);
        const remind = (actor = 'chair', id = assignment) => call(actor, 'POST', `/native-chair/${draft}/review-assignments/${id}/reminder`);
        const mine = async () => (await call('second', 'GET', `/native-reviewers/${draft}/assignments`)).data.find(row => row.submission_id === paper);
        assert.equal((await mine()).reminded_at, null);
        assert.equal((await remind('second')).status, 404);
        assert.deepEqual((await Promise.all([remind(), remind()])).map(result => result.status).sort(), [204, 409]);
        assert.ok((await mine()).reminded_at);
        await setDeadline('-1 second');
        assert.equal((await mine()).overdue, true);
        assert.deepEqual([(await remind()).status, (await remind()).status], [204, 409], 'a new deadline allows one more');
        await db.query('DELETE FROM native_review_deadline WHERE draft_id = $1', [draft]);
        assert.equal((await remind('chair', mainAssignment)).status, 409, 'a submitted review needs no reminder');
    });

    await t.test('losing the appointment ends every review', async () => {
        assert.equal((await save('second', main, 0)).status, 200);
        await db.query('UPDATE native_reviewer_appointment SET revoked_at = clock_timestamp() WHERE id = $1', [appointments.second]);
        assert.equal((await call('second', 'GET', reviewPath(main))).status, 404);
        assert.equal((await save('second', main, 1)).status, 404);
        assert.equal((await submit('second', main, 1)).status, 404);
    });
});
