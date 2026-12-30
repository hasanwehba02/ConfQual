import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import accessRoutes from '../routes/conferenceAccessRoutes.js';
import { db, skip, startDecisionFixture } from './nativeDecisionFixture.mjs';

// Checks across phases, written by someone who did not write the routes.
test('authorization holds when roles, conflicts and stages combine', { skip }, async t => {
    const f = await startDecisionFixture(t, { deadlineInMinutes: -120 });
    const { actors, draft, chairUrl, paper, conflict, assign, review, call, decide, preview, release } = f;
    const one = async (sql, params) => (await db.query(sql, params)).rows[0];
    const moved = { headers: { 'x-email': 'assistant-now@example.test' } };
    const stage = (track, version, actor = 'lead', options) => call(actor, `${chairUrl}/stages`, { track, stage: 'rebuttal', version,
        opensAt: new Date(Date.now() - 60000).toISOString(), closesAt: new Date(Date.now() + 3600000).toISOString() }, options);
    const invited = (table, address, name, status = 'accepted') => db.query(`INSERT INTO ${table} (draft_id, email, invited_by, expires_at, status, accepted_by, resolved_at)
        VALUES ($1, $2, $3, now() + interval '1 day', $4, $5, now())`, [draft, address, actors.lead, status, actors[name]]);
    // Links a native paper to an imported one with a conflict for the given address, or for nobody known.
    async function linkImport(id, address, { claimedBy = null, track = 'research' } = {}) {
        const series = await one('INSERT INTO conference_series (workspace_id, name) VALUES ($1, $2) RETURNING id', [f.workspace, randomUUID()]);
        const edition = await one('INSERT INTO edition (workspace_id, conference_id, year) VALUES ($1, $2, 2028) RETURNING id', [f.workspace, series.id]);
        const person = async email => one(`WITH r AS (INSERT INTO researcher (workspace_id, first_name, last_name, email) VALUES ($1, 'Synthetic', 'Person', $2) RETURNING id)
            INSERT INTO participant (workspace_id, researcher_id, edition_id) SELECT $1, id, $3 FROM r RETURNING id`, [f.workspace, email, edition.id]);
        const [owner, other] = [await person(`${randomUUID()}@example.test`), await person(address)];
        const link = async (submission, participant, number, account) => {
            const source = await one('INSERT INTO paper (workspace_id, edition_id, external_submission_id, title) VALUES ($1, $2, $3, \'Imported\') RETURNING id',
                [f.workspace, edition.id, number]);
            await db.query('INSERT INTO paper_author_new (workspace_id, paper_id, participant_id) VALUES ($1, $2, $3)', [f.workspace, source.id, participant.id]);
            await db.query(`INSERT INTO native_import_continuation (draft_id, workspace_id, year, edition_id, paper_id, participant_id, title, track,
                    nominated_email, nominated_by, expires_at, status, claimed_by, submission_id, claimed_at, linked_by, linked_at)
                SELECT $1, $2, 2028, $3, $4, $5, 'Imported', s.track, 'author@example.test', $6, now(), 'linked', $7, s.id, now(), $6, now()
                FROM native_submission s WHERE s.id = $8`, [draft, f.workspace, edition.id, source.id, participant.id, actors.lead, account, submission]);
            return source;
        };
        const source = await link(id, owner, 1, actors.author);
        await db.query('INSERT INTO conflict (workspace_id, paper_id, participant_id) VALUES ($1, $2, $3)', [f.workspace, source.id, other.id]);
        if (claimedBy) await link(await paper({ by: claimedBy, track }), other, 2, actors[claimedBy]);
    }
    const remove = id => db.query('DELETE FROM native_submission WHERE id = $1', [id]);
    const removeImports = async () => {
        await db.query('DELETE FROM native_import_continuation WHERE workspace_id = $1', [f.workspace]);
        await db.query('DELETE FROM conference_series WHERE workspace_id = $1', [f.workspace]);
        await db.query('DELETE FROM researcher WHERE workspace_id = $1', [f.workspace]);
    };

    await t.test('an imported conflict stops a chair from revoking reviewers and opening stages, under any address they used', async () => {
        const id = await paper({ track: 'demos' });
        const appointment = await f.appoint('reviewer3', 'demos', draft);
        const revoke = options => call('assistant', `${chairUrl}/reviewer-appointments/${appointment}`, undefined, { method: 'DELETE', ...options });
        await linkImport(id, 'assistant@example.test');
        for (const options of [{}, moved]) {
            assert.equal((await stage('demos', 0, 'assistant', options)).status, 403, `stage ${JSON.stringify(options)}`);
            assert.equal((await revoke(options)).status, 403, `revocation ${JSON.stringify(options)}`);
        }
        await removeImports();
        await remove(id);
    });

    await t.test('every address an account proved in this conference counts as its own', async () => {
        const sees = async id => (await call('assistant', `${chairUrl}/decisions/${id}`, undefined, moved)).status;
        await invited('native_author_invitation', 'assistant-author@example.test', 'assistant', 'revoked');
        const own = await paper({ by: 'assistant' });
        await db.query("UPDATE native_submission_revision SET author_email = 'assistant-submitted@example.test' WHERE submission_id = $1", [own]);
        const joined = await paper();
        await db.query("INSERT INTO native_submission_coauthor (submission_id, email, account_id) VALUES ($1, 'assistant-coauthor@example.test', $2)", [joined, actors.assistant]);
        await db.query('INSERT INTO native_registration_setting (draft_id, capacity, is_open, updated_by) VALUES ($1, 9, true, $2)', [draft, actors.lead]);
        const registered = { headers: { 'x-email': 'assistant-registered@example.test' } };
        assert.equal((await call('assistant', `/native-registration/${draft}`, { name: 'Synthetic' }, registered)).status, 201);
        assert.equal((await call('assistant', `/native-registration/${draft}`, undefined, { method: 'DELETE', ...registered })).status, 204);
        for (const address of ['author', 'submitted', 'coauthor', 'registered']) {
            const id = await paper({ coauthors: [{ name: 'Listed', email: `assistant-${address}@example.test` }] });
            assert.equal(await sees(id), 404, address);
            await remove(id);
        }
        const unrelated = await paper({ coauthors: [{ name: 'Listed', email: 'someone@example.test' }] });
        assert.equal(await sees(unrelated), 200);
        for (const id of [own, joined, unrelated]) await remove(id);
    });

    await t.test('an imported conflict of a person known only by their linked account hides the paper from them', async () => {
        const id = await paper();
        await linkImport(id, null, { claimedBy: 'assistant' });
        assert.equal((await call('assistant', `${chairUrl}/decisions/${id}`)).status, 404);
        assert.equal((await call('assistant', `${chairUrl}/submissions/${id}`)).status, 404);
        await removeImports();
        await remove(id);
        await db.query('DELETE FROM native_submission WHERE author_id = $1', [actors.assistant]);
    });

    await t.test('a lead cannot link an imported paper that names an address they submitted with', async () => {
        const own = await paper({ by: 'lead' });
        const id = await paper();
        await linkImport(id, 'lead@example.test');
        const listed = async options => (await call('lead', `/drafts/${draft}/import-continuations`, undefined, options)).body.length;
        assert.deepEqual([await listed(), await listed({ headers: { 'x-email': 'lead-now@example.test' } })], [0, 0]);
        await removeImports();
        for (const each of [own, id]) await remove(each);
    });

    await t.test('every native chair and reviewer route asks for MFA and a verified email', async () => {
        const paths = [];
        const walk = (stack, prefix) => stack.forEach(({ route, handle, slash }) => {
            if (route) Object.keys(route.methods).forEach(method => paths.push([method.toUpperCase(), prefix + route.path]));
            else if (handle.stack) walk(handle.stack, slash === false ? `${prefix}/native-author` : prefix);
        });
        const router = accessRoutes.createConferenceAccessRouter((_req, _res, next) => next());
        walk(router.stack, '');
        assert.ok(paths.length > 90, `${paths.length} routes found`);
        const open = { mfa: [], email: [] };
        for (const [method, route] of paths) {
            const url = route.replace(/:draftId/, draft).replace(/:track/, 'research').replace(/:(conferenceId|editionId|paperId|version|page)/g, '1')
                .replace(/:[a-zA-Z]+/g, () => randomUUID());
            const body = method === 'GET' || method === 'DELETE' ? undefined : {};
            if ((await call('lead', url, body, { method, mfa: false })).status !== 403) open.mfa.push(`${method} ${route}`);
            if ((await call('lead', url, body, { method, headers: { 'x-unverified': '1' } })).status !== 403) open.email.push(`${method} ${route}`);
        }
        // Authors, attendees and people answering an invitation need no MFA. A new route shows up here.
        const people = /^\w+ \/native-(author|program|operations|camera-ready|registration)(\/|$)|^\w+ \/native-reviewers\/invitations(\/|$)|^\w+ \/native-subreviewers\/delegations(\/:delegationId\/(accept|decline))?$/;
        assert.deepEqual(open.mfa.filter(route => /\/(native-|drafts)/.test(route) && !people.test(route)), []);
        // Accepting an author invitation compares the address itself, so it answers 404.
        assert.deepEqual(open.email.filter(route => /\/native-/.test(route)), ['POST /native-author/invitations/:invitationId/accept']);
    });

    await t.test('suggestions follow the rules of a manual assignment', async () => {
        const id = await paper();
        const appointment = await f.appoint('reviewer2', 'research', draft);
        const url = `${chairUrl}/reviewers/research/suggestions`;
        const suggested = async () => (await call('lead', url, { reviewersPerPaper: 1, maxPerReviewer: 5 })).body.suggestions
            .some(row => row.submission_id === id && row.appointment_id === appointment);
        const apply = async () => (await call('lead', `${url}/apply`, { maxPerReviewer: 5, assignments: [{ submissionId: id, appointmentId: appointment }] })).status;
        const profile = (available, capacity) => db.query('UPDATE native_reviewer_appointment SET available = $2, capacity = $3 WHERE id = $1', [appointment, available, capacity]);
        await db.query("INSERT INTO native_possible_conflict (submission_id, reviewer_id, reason) VALUES ($1, $2, 'Unsure')", [id, actors.reviewer2]);
        assert.deepEqual([await suggested(), await apply()], [false, 409], 'undecided conflict');
        await db.query('DELETE FROM native_possible_conflict WHERE submission_id = $1', [id]);
        await profile(false, null);
        assert.deepEqual([await suggested(), await apply()], [false, 409], 'unavailable');
        await profile(true, 0);
        assert.deepEqual([await suggested(), await apply()], [false, 409], 'over capacity');
        await profile(true, 1);
        assert.deepEqual([await suggested(), await apply()], [true, 201]);
        await profile(true, null);
        await remove(id);
    });

    await t.test('a review whose reviewer lost access is not counted as one', async () => {
        const id = await paper();
        const appointment = await f.appoint('listed', 'research', draft);
        await review(await assign(id, 'listed'), 'Synthetic review');
        const count = async () => (await call('lead', `${chairUrl}/decisions`)).body.find(row => row.id === id).reviews;
        assert.equal(await count(), 1);
        await db.query('UPDATE native_reviewer_appointment SET revoked_at = now() WHERE id = $1', [appointment]);
        assert.equal(await count(), 0);
        await remove(id);
    });

    await t.test('a chair who reviews cannot end their own pending assignment to read the other reviews', async () => {
        const id = await paper();
        await review(await assign(id, 'reviewer3'), 'Other review');
        const own = await assign(id, 'assistant');
        const appointment = await f.appoint('assistant', 'research', draft);
        const end = async (actor, path) => (await call(actor, `${chairUrl}/${path}`, undefined, { method: 'DELETE' })).status;
        const reads = async () => (await call('assistant', `${chairUrl}/decisions/${id}`)).status;
        assert.equal(await reads(), 409);
        assert.equal(await end('assistant', `review-assignments/${own}`), 403);
        assert.equal(await end('assistant', `reviewer-appointments/${appointment}`), 403);
        assert.equal(await reads(), 409);
        assert.equal(await end('lead', `review-assignments/${own}`), 204, 'another chair can end it');
        assert.equal(await reads(), 200);
        await remove(id);
    });

    await t.test('a decision by a chair who then declares a conflict is not released until another chair records it', async () => {
        const id = await paper();
        assert.equal((await decide(id, {}, 'assistant')).status, 201);
        const [before] = await preview([id]);
        assert.equal(before.status, 'ready');
        assert.equal((await call('assistant', `${chairUrl}/submissions/${id}/conflict`, undefined, { method: 'POST' })).status, 204);
        assert.equal((await preview([id]))[0].status, 'decider_conflicted');
        assert.equal((await release([before]))[0].status, 'decider_conflicted');
        assert.equal((await decide(id, { version: 1 })).status, 201);
        assert.equal((await release(await preview([id])))[0].status, 'released');
        await remove(id);
    });

    await t.test('no route tells a conflicted chair, a blind reviewer, an author or an ended reviewer what others hide', async () => {
        const id = await paper({ title: 'HIDDEN-TITLE', coauthors: [{ name: 'HIDDEN-COAUTHOR', email: 'coauthor@example.test' }] });
        const other = await paper({ title: 'Open paper', by: 'stranger' });
        for (const name of ['reviewer1', 'reviewer2']) await review(await assign(id, name), `COMMENT-${name}`);
        await assign(other, 'reviewer1');
        const discuss = (actor, body) => call(actor, actor === 'lead' ? `${chairUrl}/decisions/${id}/discussion`
            : `/native-reviewers/${draft}/assignments/${id}/discussion`, { requestId: randomUUID(), body });
        await db.query(`INSERT INTO native_stage_window (draft_id, track, stage, version, opens_at, closes_at, set_by)
            VALUES ($1, 'research', 'discussion', 1, now() - INTERVAL '1 hour', now() + INTERVAL '1 hour', $2)`, [draft, f.actors.lead]);
        assert.equal((await discuss('lead', 'CHAIR-MESSAGE')).status, 200);
        assert.equal((await discuss('reviewer1', 'REVIEWER-MESSAGE')).status, 200);
        assert.equal((await decide(id)).status, 201);
        await conflict(id, 'assistant');

        const read = async (actor, urls) => {
            const found = [];
            for (const [url, body] of urls.map(url => [].concat(url))) {
                const response = await call(actor, url, body);
                found.push([url, response.status, response.text]);
            }
            return found;
        };
        const holds = (rows, secrets) => rows.flatMap(([url, , text]) => secrets.filter(secret => text.includes(secret)).map(secret => `${url}: ${secret}`));
        const chairRoutes = [`${chairUrl}/decisions`, `${chairUrl}/decisions/${id}`, `${chairUrl}/decisions/${id}/discussion`, `${chairUrl}/submissions`,
            `${chairUrl}/submissions/${id}`, `${chairUrl}/submissions/${id}/reviews`, `${chairUrl}/submissions/${id}/reviewer-options`,
            `${chairUrl}/submissions/${other}/reviewer-options`, `${chairUrl}/reviewers/research/assignments`, `${chairUrl}/program`,
            `${chairUrl}/camera-ready`, `${chairUrl}/registration`, `${chairUrl}/stages`, `${chairUrl}/review-deadlines`,
            `/drafts/${draft}/reviewer-invitations`, '/native-program', '/native-operations',
            [`${chairUrl}/decision-preview`, { submissionIds: [id] }], [`${chairUrl}/reviewers/research/suggestions`, { reviewersPerPaper: 3, maxPerReviewer: 9 }]];
        const everything = ['HIDDEN', 'COMMENT-', 'MESSAGE', 'SECRET', '"outcome":"'];
        assert.deepEqual(holds(await read('assistant', chairRoutes), everything), []);
        const options = (await call('assistant', `${chairUrl}/submissions/${other}/reviewer-options`)).body.reviewers;
        assert.equal(options.find(row => row.email === 'reviewer1@example.test').papers, 1, 'the hidden paper is not in the count');
        assert.deepEqual(holds(await read('lead', chairRoutes), ['author@example.test', 'HIDDEN-COAUTHOR']), [], 'an anonymous track names no author before release');

        const reviewerRoutes = [`/native-reviewers/${draft}/assignments`, `/native-reviewers/${draft}/assignments/${id}`,
            `/native-reviewers/${draft}/assignments/${id}/review`, `/native-reviewers/${draft}/assignments/${id}/discussion`,
            `/native-reviewers/${draft}/bids/research`, '/native-reviewers/discussions', '/native-reviewers/invitations', '/native-program', '/native-operations'];
        // The open discussion shows the other reviews, without names and comments to chairs. No other route does.
        assert.deepEqual(holds(await read('reviewer1', reviewerRoutes), ['author@example.test', 'HIDDEN-COAUTHOR', 'reviewer2@', 'lead@', 'COMMENT-reviewer2',
            '"outcome":"', 'SECRET-RATIONALE', actors.author, actors.reviewer2, actors.lead]),
        [`/native-reviewers/${draft}/assignments/${id}/discussion: COMMENT-reviewer2`]);
        assert.doesNotMatch((await call('reviewer1', `/native-reviewers/${draft}/assignments/${id}/discussion`)).text, /SECRET/);
        assert.deepEqual((await read('reviewer1', chairRoutes)).filter(([url, status]) => url.startsWith(chairUrl) && status !== 404), []);

        const authorPaper = `/native-author/${draft}/tracks/research/submissions/${id}`;
        const authorRoutes = [authorPaper, `${authorPaper}/decision`, `${authorPaper}/rebuttal`, `/native-camera-ready/${draft}`, '/native-program'];
        assert.deepEqual(holds(await read('author', authorRoutes), ['COMMENT-', 'MESSAGE', 'SECRET', 'reviewer', 'accept"']), []);

        // Losing the appointment ends every read, although the assignment row itself stays.
        const appointment = await f.appoint('reviewer1', 'research', draft);
        await db.query('UPDATE native_reviewer_appointment SET revoked_at = now() WHERE id = $1', [appointment]);
        assert.deepEqual(holds(await read('reviewer1', reviewerRoutes), ['HIDDEN', 'COMMENT-', 'MESSAGE']), []);
        const [ready] = await preview([id]);
        assert.deepEqual(ready.content.reviews.map(row => row.comments), ['COMMENT-reviewer2']);

        // A conflict declared after submitting ends the reads too, and the review is no longer sent to authors.
        await conflict(id, 'reviewer2');
        assert.deepEqual(holds(await read('reviewer2', reviewerRoutes), ['HIDDEN', 'COMMENT-', 'MESSAGE']), []);
        const [again] = await preview([id]);
        assert.deepEqual(again.content.reviews, []);
        assert.equal((await release([again]))[0].status, 'released');
        assert.deepEqual(holds(await read('assistant', chairRoutes.filter(url => url !== `${chairUrl}/program`)), everything), [], 'after release');
    });
});
