import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import express from 'express';
import accessRoutes from '../routes/conferenceAccessRoutes.js';
import { db, skip, startDecisionFixture } from './nativeDecisionFixture.mjs';

test('native chairs: deciding alone, conflicts, track settings, and reviewing', { skip }, async t => {
    const f = await startDecisionFixture(t);
    const { call, chairUrl, decide, preview, release, authorDecision } = f;
    const one = async (sql, params) => (await db.query(sql, params)).rows[0];
    const releases = async id => (await db.query('SELECT decision_version, released_by FROM native_decision_release WHERE submission_id = $1 ORDER BY 1', [id])).rows;
    const declare = (id, actor) => call(actor, `${chairUrl}/submissions/${id}/conflict`, {});
    const statusOf = async rows => (await rows)[0].status;
    const appoint = /invite an assisting chair in Conference setup/;

    // Links a native paper to an imported one that names `address` in a conflict.
    async function importConflict(id, address) {
        const { workspace, draft, actors } = f;
        const series = await one('INSERT INTO conference_series (workspace_id, name) VALUES ($1, $2) RETURNING id', [workspace, `Imported ${id}`]);
        const edition = await one('INSERT INTO edition (workspace_id, conference_id, year) VALUES ($1, $2, 2028) RETURNING id', [workspace, series.id]);
        const person = async email => (await one(`WITH r AS (INSERT INTO researcher (workspace_id, first_name, last_name, email)
            VALUES ($1, 'Synthetic', 'Person', $2) RETURNING id)
            INSERT INTO participant (workspace_id, researcher_id, edition_id) SELECT $1, id, $3 FROM r RETURNING id`, [workspace, email, edition.id])).id;
        const owner = await person(`owner-${id}@example.test`);
        const paper = await one(`INSERT INTO paper (workspace_id, edition_id, external_submission_id, title)
            VALUES ($1, $2, 1, 'Imported') RETURNING id`, [workspace, edition.id]);
        await db.query('INSERT INTO paper_author_new (workspace_id, paper_id, participant_id) VALUES ($1, $2, $3)', [workspace, paper.id, owner]);
        await db.query('INSERT INTO conflict (workspace_id, paper_id, participant_id) VALUES ($1, $2, $3)', [workspace, paper.id, await person(address)]);
        await db.query(`INSERT INTO native_import_continuation (draft_id, workspace_id, year, edition_id, paper_id, participant_id,
                title, track, nominated_email, nominated_by, expires_at, status, claimed_by, submission_id, claimed_at, linked_by, linked_at)
            VALUES ($1, $2, 2028, $3, $4, $5, 'Imported', 'research', $6, $7, now(), 'linked', $8, $9, now(), $7, now())`,
        [draft, workspace, edition.id, paper.id, owner, f.email('author'), actors.lead, actors.author, id]);
    }

    await t.test('the lead decides and releases alone, but only what they previewed', async () => {
        const id = await f.paper();
        await decide(id);
        const direct = papers => call('lead', `${chairUrl}/decision-releases`, { papers });
        for (const papers of [[{ submissionId: id }], [{ submissionId: id, version: 1 }], [{ submissionId: id, version: 1, contentHash: '' }]]) {
            assert.equal((await direct(papers)).status, 400);
        }
        assert.equal((await direct([{ submissionId: id, version: 1, contentHash: 'a'.repeat(64) }])).body[0].status, 'changed');
        const [ready] = await preview([id]);
        assert.equal((await direct([{ submissionId: id, version: 2, contentHash: ready.contentHash }])).body[0].status, 'changed');
        assert.deepEqual(await releases(id), []);
        assert.equal(await statusOf(release([ready])), 'released');
        assert.deepEqual(await releases(id), [{ decision_version: 1, released_by: f.actors.lead }]);
    });

    await t.test('a conflict of the deciding chair, from any source, needs a new decision by another chair', async () => {
        const sources = {
            declared: id => declare(id, 'lead'),
            'coauthor listing': id => f.revise(id, 2, { coauthors: [{ name: 'Lead', email: f.email('lead') }] }),
            imported: id => importConflict(id, f.email('lead'))
        };
        for (const [source, add] of Object.entries(sources)) {
            const id = await f.paper();
            await decide(id);
            const [ready] = await preview([id]);
            await add(id);

            assert.equal(await statusOf(preview([id])), 'unavailable', source);
            assert.equal(await statusOf(release([ready])), 'unavailable', source);
            const again = await decide(id, { version: 1 });
            assert.equal(again.status, 404, source);
            assert.match(again.body.error, appoint);

            const refused = source === 'coauthor listing' ? 'paper_changed' : 'decider_conflicted';
            assert.equal(await statusOf(preview([id], 'assistant')), refused, source);
            assert.equal(await statusOf(release([ready], 'assistant')), refused, source);
            assert.deepEqual(await releases(id), [], source);
            assert.equal((await decide(id, { version: 1 }, 'assistant')).status, 201, source);
            assert.equal(await statusOf(release(await preview([id], 'assistant'), 'assistant')), 'released', source);
            assert.deepEqual(await releases(id), [{ decision_version: 2, released_by: f.actors.assistant }], source);
        }
    });

    await t.test('a conflict committed while a release waits stops that release', async () => {
        const id = await f.paper();
        await decide(id);
        const ready = await preview([id], 'assistant');
        const client = await db.connect();
        let pending;
        try {
            await client.query('BEGIN');
            await client.query('SELECT 1 FROM native_submission WHERE id = $1 FOR UPDATE', [id]);
            await client.query('INSERT INTO native_submission_conflict (submission_id, account_id) VALUES ($1, $2)', [id, f.actors.lead]);
            pending = release(ready, 'assistant');
            await new Promise(resolve => setTimeout(resolve, 200));
            await client.query('COMMIT');
        } finally {
            client.release();
        }
        assert.equal(await statusOf(pending), 'decider_conflicted');
        assert.deepEqual(await releases(id), []);

        for (let round = 0; round < 5; round++) {
            const raced = await f.paper();
            await decide(raced);
            const shown = await preview([raced], 'assistant');
            const [rows, declared] = await Promise.all([release(shown, 'assistant'), declare(raced, 'lead')]);
            assert.equal(declared.status, 204);
            const { early } = await one(`SELECT EXISTS (SELECT 1 FROM native_decision_release x JOIN native_submission_conflict c USING (submission_id)
                WHERE x.submission_id = $1 AND c.declared_at < x.released_at) AS early`, [raced]);
            assert.equal(early, false, 'nothing is released after the conflict');
            assert.ok(['released', 'decider_conflicted'].includes(rows[0].status), rows[0].status);
        }
    });

    await t.test('a conflict after the release is recorded and leaves the release in place', async () => {
        const id = await f.paper();
        await decide(id);
        await release(await preview([id]));
        assert.equal((await declare(id, 'lead')).status, 204);
        assert.ok(await one('SELECT 1 FROM native_submission_conflict WHERE submission_id = $1 AND account_id = $2', [id, f.actors.lead]));
        assert.equal((await authorDecision('author', id)).body.content.outcome, 'accept');
        assert.equal((await decide(id, { version: 1 })).status, 404, 'a correction needs another chair');
        assert.equal((await decide(id, { version: 1, outcome: 'reject' }, 'assistant')).status, 201);
        assert.equal(await statusOf(release(await preview([id], 'assistant'), 'assistant')), 'released');
    });

    await t.test('a chair with a conflict on a track cannot set its review deadline or bidding', async () => {
        const deadline = { deadline: new Date(Date.now() + 86400000).toISOString() };
        const changes = track => [
            ['PUT', `${chairUrl}/review-deadlines/${track}`, deadline, 200], ['PUT', `${chairUrl}/bidding/${track}`, undefined, 204],
            ['DELETE', `${chairUrl}/bidding/${track}`, undefined, 204]];
        // An earlier part of this test left conflicts of the lead on research papers.
        for (const [method, url, body] of changes('research')) {
            const refused = await call('lead', url, body, { method });
            assert.equal(refused.status, 403, `${method} ${url}`);
            assert.match(refused.body.error, /conflict of interest on this track.*another chair/);
            assert.match(refused.body.error, appoint);
        }
        assert.equal((await db.query('SELECT 1 FROM native_review_deadline WHERE draft_id = $1', [f.draft])).rowCount, 0);
        for (const [actor, track] of [['assistant', 'research'], ['lead', 'demos']]) {
            for (const [method, url, body, status] of changes(track)) {
                assert.equal((await call(actor, url, body, { method })).status, status, `${actor} ${method} ${url}`);
            }
        }
        // Being named by an author who was never confirmed blocks nobody: any author could do that to every chair.
        await f.paper({ track: 'demos', coauthors: [{ name: 'Lead', email: f.email('lead') }] });
        assert.equal((await call('lead', `${chairUrl}/bidding/demos`, undefined, { method: 'PUT' })).status, 204);

        const hidden = await f.paper();
        const assignment = await f.assign(hidden, 'reviewer1');
        await f.conflict(hidden, 'lead');
        const single = `${chairUrl}/review-assignments/${assignment}`;
        const until = { until: new Date(Date.now() + 2 * 86400000).toISOString() };
        assert.equal((await call('lead', `${single}/extension`, until, { method: 'PUT' })).status, 404);
        assert.equal((await call('lead', `${single}/reminder`, {})).status, 404);
        assert.equal((await call('assistant', `${single}/extension`, until, { method: 'PUT' })).status, 200);
        assert.equal((await call('assistant', `${single}/reminder`, {})).status, 204);
    });

    await t.test('a chair who could read the reviews of a paper cannot become its reviewer', async () => {
        const mine = await f.appoint('assistant', 'research', f.draft);
        const assignUrl = `${chairUrl}/reviewers/research/assignments`;
        const assign = (submissionId, actor = 'assistant', appointmentId = mine) => call(actor, assignUrl, { submissionId, appointmentId });
        const active = async id => (await db.query(`SELECT 1 FROM native_review_assignment
            WHERE submission_id = $1 AND appointment_id = $2 AND revoked_at IS NULL`, [id, mine])).rowCount;

        const read = await f.paper();
        await f.review(await f.assign(read, 'reviewer1'), 'OTHER-REVIEW');
        assert.equal((await call('assistant', `${chairUrl}/submissions/${read}/reviews`)).body.length, 1);
        for (const actor of ['assistant', 'lead']) {
            const refused = await assign(read, actor);
            assert.equal(refused.status, 409, actor);
            assert.match(refused.body.error, /as a chair/);
        }
        assert.equal(await active(read), 0);
        assert.equal((await assign(read, 'lead', await f.appoint('reviewer2', 'research', f.draft))).status, 201, 'other reviewers are unaffected');

        // The reverse order: assigned first, so the other reviews stay hidden until their own is in.
        const first = await f.paper();
        const own = await assign(first);
        assert.equal(own.status, 201);
        await f.review(await f.assign(first, 'reviewer1'), 'OTHER-REVIEW');
        assert.equal((await call('assistant', `${chairUrl}/submissions/${first}/reviews`)).status, 403);
        assert.equal((await call('lead', `${chairUrl}/review-assignments/${own.body.id}`, undefined, { method: 'DELETE' })).status, 204);
        assert.equal((await assign(first, 'lead')).status, 409, 'after a revocation they could read the reviews');

        // Only their own review exists, so there was nothing else to read.
        const alone = await f.paper();
        const earlier = await assign(alone);
        await f.review(earlier.body.id, 'MINE');
        await call('lead', `${chairUrl}/review-assignments/${earlier.body.id}`, undefined, { method: 'DELETE' });
        assert.equal((await assign(alone, 'lead')).status, 201);
    });

    await t.test('suggestions leave out such a chair, and a removed chair still counts', async () => {
        const mine = await f.appoint('assistant', 'demos', f.draft);
        const other = await f.appoint('reviewer1', 'demos', f.draft);
        const [read, unread] = [await f.paper({ track: 'demos' }), await f.paper({ track: 'demos' })];
        await f.review(await f.assign(read, 'reviewer1', { track: 'demos' }), 'OTHER-REVIEW');
        await db.query("DELETE FROM native_submission WHERE draft_id = $1 AND track = 'demos' AND id <> ALL($2)", [f.draft, [read, unread]]);
        const url = `${chairUrl}/reviewers/demos/suggestions`;
        const pairs = (await call('lead', url, { reviewersPerPaper: 2, maxPerReviewer: 10 })).text;
        assert.ok(pairs.includes(unread) && pairs.includes(mine));
        const apply = submissionId => call('lead', `${url}/apply`, { maxPerReviewer: 10, assignments: [{ submissionId, appointmentId: mine }] });
        assert.equal((await apply(read)).status, 409);
        assert.equal((await apply(unread)).status, 201);
        assert.ok(other);

        const { id: invitation } = await one('SELECT id FROM native_chair_invitation WHERE accepted_by = $1', [f.actors.assistant]);
        assert.equal((await call('lead', `/drafts/${f.draft}/chair-invitations/${invitation}`, undefined, { method: 'DELETE' })).status, 204);
        const later = await f.paper({ track: 'demos' });
        await f.review(await f.assign(later, 'reviewer1', { track: 'demos' }), 'AFTER-REMOVAL');
        const assign = submissionId => call('lead', `${chairUrl}/reviewers/demos/assignments`, { submissionId, appointmentId: mine });
        assert.equal((await assign(read)).status, 409, 'they were a chair when this review arrived');
        assert.equal((await assign(later)).status, 201, 'they were no longer a chair when this one arrived');
    });
});

// Every route of a chair, from the mounted router, so a new route is checked too.
test('every chair route needs an authenticator code, and a verified email where listed', { skip }, async t => {
    const mounted = [];
    const walk = router => router.stack.forEach(layer => {
        if (layer.route) for (const { method } of layer.route.stack) mounted.push(`${method.toUpperCase()} ${layer.route.path}`);
        else if (layer.handle.stack) walk(layer.handle);
    });
    const stop = Object.assign(new Error('reached'), { statusCode: 418 });
    walk(accessRoutes.createConferenceAccessRouter((_req, _res, next) => next(stop)));
    const routes = [...new Set(mounted)].filter(route => /^\S+ \/(native-chair|drafts)\b/.test(route));
    assert.ok(routes.length >= 60, String(routes.length));

    let mfaPasses;
    const app = express();
    app.use((req, _res, next) => { req.user = { sub: randomUUID() }; req.authUser = { email: 'chair@example.test', email_confirmed_at: null }; next(); });
    app.use(accessRoutes.createConferenceAccessRouter((_req, _res, next) => next(mfaPasses ? undefined : stop)));
    app.use((error, _req, res, _next) => res.status(error.statusCode ?? 500).json({ error: error.message }));
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise(resolve => server.close(resolve)));
    await new Promise(resolve => server.once('listening', resolve));
    const ask = async route => {
        const [method, path] = route.split(' ');
        const response = await fetch(`http://127.0.0.1:${server.address().port}${path.replace(/:track/, 'research').replace(/:version/, '1').replace(/:\w+/g, () => randomUUID())}`, { method });
        return [response.status, (await response.text())];
    };
    const unverified = [];
    for (const route of routes) {
        mfaPasses = false;
        assert.equal((await ask(route))[0], 418, `${route} reached without MFA`);
        mfaPasses = true;
        const [status, text] = await ask(route);
        if (status !== 403 || !text.includes('verified email')) unverified.push(route);
    }
    // Setup by the lead chair, checked by account: these return no paper, review or decision.
    assert.deepEqual(unverified.sort(), ['DELETE /drafts/:draftId/author-invitations/:invitationId', 'GET /drafts',
        'GET /drafts/:draftId/author-invitations', 'GET /drafts/:draftId/deadlines', 'GET /drafts/:draftId/publication',
        'GET /drafts/:draftId/publication-validation', 'GET /drafts/:draftId/tracks', 'GET /drafts/:draftId/tracks/:track/rehearsal',
        'POST /drafts', 'POST /drafts/:draftId/author-invitations', 'POST /drafts/:draftId/publication',
        'POST /drafts/:draftId/tracks/:track/deadline-extension', 'PUT /drafts/:draftId/tracks/:track']);
});
