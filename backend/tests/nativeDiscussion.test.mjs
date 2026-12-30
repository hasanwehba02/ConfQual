import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { db, skip, startDecisionFixture } from './nativeDecisionFixture.mjs';

test('native discussion and optional stages', { skip }, async t => {
    const f = await startDecisionFixture(t, { deadlineInMinutes: -120 });
    const { call, chairUrl, decide, preview, release, authorDecision } = f;
    const chairThread = id => `${chairUrl}/decisions/${id}/discussion`;
    const reviewerThread = (id, draftId = f.draft) => `/native-reviewers/${draftId}/assignments/${id}/discussion`;
    const rebuttalUrl = id => `/native-author/${f.draft}/tracks/research/submissions/${id}/rebuttal`;
    const metaUrl = id => `${chairUrl}/decisions/${id}/meta-review`;
    const say = (actor, url, body, requestId = randomUUID()) => call(actor, url, { requestId, body });
    const write = (actor, url, body, version = 0, requestId = randomUUID()) => call(actor, url, { requestId, version, body });
    const at = minutes => new Date(Date.now() + minutes * 60 * 1000).toISOString();
    const setStage = (stage, version, opensAt, closesAt, { actor = 'lead', track = 'research' } = {}) =>
        call(actor, `${chairUrl}/stages`, { track, stage, version, opensAt, closesAt });

    await t.test('only eligible chairs and reviewers with a submitted review take part, under stable numbers', async () => {
        const id = await f.paper();
        const first = await f.assign(id, 'reviewer1');
        const second = await f.assign(id, 'reviewer2');
        await f.assign(id, 'reviewer3');
        await f.review(second, 'Second reviewer');
        assert.equal((await call('reviewer1', reviewerThread(id))).status, 404, 'no own review yet');
        assert.equal((await say('reviewer1', reviewerThread(id), 'early')).status, 404);
        await f.review(first, 'First reviewer');

        assert.equal((await say('lead', chairThread(id), 'From the chair')).status, 200);
        assert.equal((await say('reviewer2', reviewerThread(id), 'From two')).status, 200);
        const thread = await say('reviewer1', reviewerThread(id), 'From one');
        const summary = body => body.messages.map(row => [row.author, row.body, row.mine]);
        assert.deepEqual(summary(thread.body), [['Chair', 'From the chair', false], ['Reviewer 2', 'From two', false], ['Reviewer 1', 'From one', true]]);
        assert.doesNotMatch(thread.text, /example\.test|reviewer_email/);
        for (const account of Object.values(f.actors)) assert.ok(!thread.text.includes(account), 'no account IDs');
        const chairs = (await call('assistant', chairThread(id))).body.messages;
        assert.deepEqual(chairs.map(row => row.reviewer_email), [null, f.email('reviewer2'), f.email('reviewer1')]);

        for (const actor of ['reviewer3', 'author', 'stranger', 'lead', 'otherLead']) {
            assert.equal((await call(actor, reviewerThread(id))).status, 404, actor);
            assert.equal((await say(actor, reviewerThread(id), 'x')).status, 404, actor);
        }
        for (const actor of ['reviewer1', 'author', 'stranger', 'otherLead']) {
            assert.equal((await call(actor, chairThread(id))).status, 404, actor);
            assert.equal((await say(actor, chairThread(id), 'x')).status, 404, actor);
        }
        assert.equal((await call('reviewer1', reviewerThread(id, f.sibling))).status, 404);
        for (const [actor, url] of [['lead', chairThread(id)], ['reviewer1', reviewerThread(id)], ['reviewer1', '/native-reviewers/discussions'], ['lead', `${chairUrl}/stages`]]) {
            assert.equal((await call(actor, url, undefined, { mfa: false })).status, 403, url);
        }
        assert.ok((await call('reviewer1', '/native-reviewers/discussions')).body.some(row => row.submission_id === id));
        assert.ok(!(await call('reviewer3', '/native-reviewers/discussions')).body.some(row => row.submission_id === id));

        await db.query('UPDATE native_review_assignment SET revoked_at = clock_timestamp() WHERE id = $1', [first]);
        assert.equal((await call('reviewer1', reviewerThread(id))).status, 404, 'revoked');
        assert.ok(!(await call('reviewer1', '/native-reviewers/discussions')).body.some(row => row.submission_id === id));
        assert.deepEqual(summary((await call('reviewer2', reviewerThread(id))).body).map(row => row[0]), ['Chair', 'Reviewer 2', 'Reviewer 1']);
        await f.conflict(id, 'reviewer2');
        assert.equal((await call('reviewer2', reviewerThread(id))).status, 404, 'conflicted');
        assert.ok(!(await call('reviewer2', '/native-reviewers/discussions')).body.some(row => row.submission_id === id));
        await f.conflict(id, 'lead');
        assert.equal((await call('lead', chairThread(id))).status, 404, 'conflicted chair');
        assert.equal((await say('lead', chairThread(id), 'x')).status, 404);
        assert.equal((await write('lead', metaUrl(id), 'x')).status, 404);
        await db.query('DELETE FROM native_submission_conflict WHERE submission_id = $1', [id]);
    });

    await t.test('a chair who reviews waits for their own review; retried messages post once', async () => {
        const id = await f.paper();
        const own = await f.assign(id, 'assistant');
        await say('lead', chairThread(id), 'SECRET');
        assert.equal((await call('assistant', chairThread(id))).status, 409);
        assert.equal((await say('assistant', chairThread(id), 'x')).status, 409);
        await f.review(own, 'Mine');
        const requestId = randomUUID();
        await Promise.all([1, 2, 3].map(() => say('assistant', chairThread(id), 'Once', requestId)));
        assert.equal((await call('assistant', chairThread(id))).body.messages.filter(row => row.body === 'Once').length, 1);
        assert.equal((await say('assistant', chairThread(id), 'Different', requestId)).status, 409);
        assert.equal((await say('assistant', chairThread(id), '  ')).status, 400);
        assert.equal((await say('assistant', chairThread(id), 'x'.repeat(10001))).status, 400);
    });

    await t.test('stages are off by default, dated, versioned, and closed to conflicted chairs', async () => {
        const id = await f.paper({ coauthors: [{ name: 'Named, not accepted', email: f.email('assistant') }] });
        await f.claimCoauthor(id, 'coauthor');
        const assignment = await f.assign(id, 'reviewer1');
        await f.review(assignment, 'Please explain the method');
        assert.deepEqual((await call('lead', `${chairUrl}/stages`)).body, []);
        const closed = (await call('author', rebuttalUrl(id))).body;
        assert.deepEqual(closed, { open: false, closes_at: null, can_write: false, reviews: [], rebuttals: [] });
        assert.equal((await write('author', rebuttalUrl(id), 'x')).status, 409);
        assert.equal((await write('lead', metaUrl(id), 'x')).status, 409);

        assert.equal((await setStage('rebuttal', 0, at(-180), at(60))).status, 400, 'before the submission deadline');
        assert.equal((await setStage('rebuttal', 0, at(60), at(30))).status, 400);
        assert.equal((await setStage('rebuttal', 0, null, at(30))).status, 400);
        for (const actor of ['author', 'reviewer1', 'stranger', 'otherLead']) {
            assert.equal((await setStage('rebuttal', 0, at(-1), at(60), { actor })).status, 404, actor);
            assert.equal((await call(actor, `${chairUrl}/stages`)).status, 404, actor);
        }
        assert.equal((await setStage('rebuttal', 0, at(30), at(60))).status, 200);
        assert.equal((await call('author', rebuttalUrl(id))).body.open, false, 'scheduled is not open');
        assert.equal((await setStage('rebuttal', 0, at(-1), at(60))).status, 409, 'stale version');
        const opened = (await setStage('rebuttal', 1, at(-1), at(60), { actor: 'assistant' })).body;
        assert.deepEqual(opened.map(row => [row.version, row.current, row.open]), [[2, true, true], [1, false, false]]);

        const seen = await call('author', rebuttalUrl(id));
        assert.deepEqual(seen.body.reviews, [{ label: 'Review 1', comments: 'Please explain the method' }]);
        assert.doesNotMatch(seen.text, /SECRET|reviewer|recommendation|confidence/i);
        assert.equal((await write('author', rebuttalUrl(id), 'We explain')).status, 200);
        assert.equal((await write('author', rebuttalUrl(id), 'Stale')).status, 409);
        assert.equal((await write('author', rebuttalUrl(id), 'We explain more', 1)).body.rebuttals.length, 2);
        const coauthor = (await call('coauthor', rebuttalUrl(id))).body;
        assert.deepEqual([coauthor.can_write, coauthor.reviews.length], [false, 1]);
        assert.equal((await write('coauthor', rebuttalUrl(id), 'x', 2)).status, 403);
        for (const actor of ['stranger', 'reviewer1', 'lead', 'otherLead']) {
            assert.equal((await call(actor, rebuttalUrl(id))).status, 404, actor);
            assert.equal((await write(actor, rebuttalUrl(id), 'x', 2)).status, 404, actor);
        }
        assert.equal((await call('reviewer1', reviewerThread(id))).body.rebuttals[0].body, 'We explain more');
        assert.equal((await call('lead', chairThread(id))).body.rebuttals.length, 2);

        const unreviewed = await f.paper();
        assert.equal((await write('author', rebuttalUrl(unreviewed), 'x')).status, 409, 'nothing to answer');

        await decide(id);
        assert.equal((await preview([id]))[0].status, 'stage_open');
        assert.equal((await setStage('rebuttal', 2, null, null)).status, 200);
        const after = (await call('author', rebuttalUrl(id))).body;
        assert.deepEqual([after.open, after.reviews.length, after.rebuttals.length], [false, 0, 2]);

        await f.conflict(unreviewed, 'lead');
        assert.equal((await setStage('rebuttal', 3, at(-1), at(60))).status, 403);
        assert.equal((await setStage('rebuttal', 0, at(-90), at(60), { track: 'demos' })).status, 400, 'demos deadline is later');
        await db.query('DELETE FROM native_submission_conflict WHERE submission_id = $1', [unreviewed]);
    });

    await t.test('meta-review is private to eligible chairs, and reopening a stage unpublishes nothing', async () => {
        const id = await f.paper();
        const assignment = await f.assign(id, 'reviewer1');
        await f.review(assignment, 'Fine');
        assert.equal((await setStage('meta_review', 0, at(-1), at(60))).status, 200);
        const saved = await Promise.all([write('lead', metaUrl(id), 'META-ONE'), write('assistant', metaUrl(id), 'META-TWO')]);
        assert.deepEqual(saved.map(row => row.status).sort(), [200, 409]);
        assert.equal((await write('reviewer1', metaUrl(id), 'x')).status, 404);
        assert.doesNotMatch((await call('reviewer1', reviewerThread(id))).text, /META/);
        await setStage('meta_review', 1, null, null);

        await decide(id);
        const ready = await preview([id]);
        assert.equal(ready[0].status, 'ready');
        assert.equal((await setStage('rebuttal', 3, at(-1), at(60))).status, 200);
        assert.equal((await release(ready))[0].status, 'stage_open', 'a stage opened after the preview');
        await setStage('rebuttal', 4, null, null);
        assert.equal((await release(ready))[0].status, 'released');
        assert.equal((await setStage('rebuttal', 5, at(-1), at(60))).status, 200);
        const seen = await authorDecision('author', id);
        assert.deepEqual(seen.body.content, ready[0].content);
        assert.doesNotMatch(seen.text, /META/);
        const { rows: [{ n }] } = await db.query("SELECT count(*)::int AS n FROM native_stage_window WHERE draft_id = $1 AND stage = 'rebuttal'", [f.draft]);
        assert.equal(n, 6, 'every change is kept');
    });
});
