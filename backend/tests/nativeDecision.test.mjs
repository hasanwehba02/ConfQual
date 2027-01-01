import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { renderNotification } from '../services/notificationTemplates.js';
import { db, skip, startDecisionFixture } from './nativeDecisionFixture.mjs';

test('notifications accept only allowed variables', () => {
    const variables = { conference_name: 'Conf', conference_year: 2028, paper_title: '{{outcome}} $&', sign_in_link: '/' };
    assert.match(renderNotification('decision_released', variables).body, /"\{\{outcome\}\} \$&"/);
    assert.match(renderNotification('decision_released', variables).body, /open My submissions to read it\.$/);
    assert.throws(() => renderNotification('decision_released', { ...variables, outcome: 'accept' }), /not allowed/);
    assert.throws(() => renderNotification('decision_released', { conference_name: 'Conf' }), /missing/);
    assert.throws(() => renderNotification('constructor', variables), /Unknown/);
});

test('native decisions: recording, preview, release, and what an author can see', { skip }, async t => {
    const f = await startDecisionFixture(t);
    const { call, chairUrl, decide, preview, release, authorDecision } = f;
    const count = async (table, id) => (await db.query(`SELECT count(*)::int AS n FROM ${table} WHERE submission_id = $1`, [id])).rows[0].n;
    const hash = '0'.repeat(64);

    await t.test('an unconflicted chair records versions; nobody else sees them', async () => {
        const id = await f.paper({ coauthors: [{ name: 'Co', email: f.email('coauthor') }, { name: 'Listed', email: f.email('listed') }] });
        await f.claimCoauthor(id, 'coauthor');
        await f.review(await f.assign(id, 'reviewer1'), 'Comment for authors');
        const opened = await call('assistant', `${chairUrl}/decisions/${id}`);
        assert.equal(opened.status, 200);
        assert.equal(opened.body.reviews[0].reviewer_email, f.email('reviewer1'));
        assert.equal(opened.body.reviews[0].counted, true);
        assert.deepEqual(opened.body.decisions, []);

        const requestId = randomUUID();
        const first = await decide(id, { requestId });
        assert.equal(first.status, 201, first.text);
        assert.equal(first.body.version, 1);
        assert.equal(first.body.decided_by, 'Lead chair');
        const retry = await decide(id, { requestId });
        assert.equal(retry.status, 200);
        assert.equal(retry.body.version, 1);
        assert.equal((await decide(id, { requestId, outcome: 'reject' })).status, 409);
        assert.equal((await decide(id, { requestId }, 'assistant')).status, 409);
        assert.equal((await decide(id)).status, 409, 'a stale version is refused');
        const second = await decide(id, { version: 1, outcome: 'reject' }, 'assistant');
        assert.equal(second.body.decided_by, f.email('assistant'));
        const { decisions } = (await call('lead', `${chairUrl}/decisions/${id}`)).body;
        assert.deepEqual(decisions.map(row => [row.version, row.outcome, row.released_at]), [[2, 'reject', null], [1, 'accept', null]]);

        for (const actor of ['author', 'coauthor', 'listed', 'reviewer1', 'stranger', 'otherLead']) {
            assert.equal((await call(actor, `${chairUrl}/decisions`)).status, 404, actor);
            assert.equal((await call(actor, `${chairUrl}/decisions/${id}`)).status, 404, actor);
            assert.equal((await decide(id, { version: 2 }, actor)).status, 404, actor);
            assert.equal((await call(actor, `${chairUrl}/decision-preview`, { submissionIds: [id] })).status, 404, actor);
            assert.equal((await call(actor, `${chairUrl}/decision-releases`, { papers: [{ submissionId: id, version: 2, contentHash: hash }] })).status, 404, actor);
        }
        for (const actor of ['author', 'coauthor']) {
            assert.deepEqual((await authorDecision(actor, id)).body, { released_at: null, content: null });
        }
        for (const actor of ['listed', 'reviewer1', 'stranger', 'lead', 'assistant', 'otherLead']) {
            assert.equal((await authorDecision(actor, id)).status, 404, actor);
        }
    });

    await t.test('chair routes need MFA and a verified email, and validate their input', async () => {
        const id = await f.paper();
        const decision = { requestId: randomUUID(), version: 0, outcome: 'accept', rationale: 'Reason' };
        const routes = [['/decisions'], [`/decisions/${id}`], [`/decisions/${id}`, decision],
            ['/decision-preview', { submissionIds: [id] }], ['/decision-releases', { papers: [{ submissionId: id, version: 1, contentHash: hash }] }]];
        for (const [url, body] of routes) {
            assert.equal((await call('lead', chairUrl + url, body, { mfa: false })).status, 403, url);
            assert.equal((await call('lead', chairUrl + url, body, { headers: { 'x-unverified': 'true' } })).status, 403, url);
        }
        for (const fields of [{ rationale: ' ' }, { rationale: undefined }, { rationale: 'x'.repeat(10001) }, { rationale: 'a\0b' },
            { outcome: 'maybe' }, { version: -1 }, { version: '0' }, { requestId: 'x' }, { message: 'x'.repeat(10001) }, { message: 4 }]) {
            assert.equal((await decide(id, fields)).status, 400, JSON.stringify(fields).slice(0, 60));
        }
        for (const submissionIds of [undefined, [], ['x'], [null], [id, id.toUpperCase()], Array.from({ length: 101 }, () => randomUUID())]) {
            assert.equal((await call('lead', `${chairUrl}/decision-preview`, { submissionIds })).status, 400);
        }
        for (const papers of [[], [null], [{ submissionId: id }], [{ submissionId: id, version: 1 }]]) {
            assert.equal((await call('lead', `${chairUrl}/decision-releases`, { papers })).status, 400);
        }
        assert.equal(await count('native_decision', id), 0);
    });

    await t.test('the preview is exactly what the author and accepted coauthors receive', async () => {
        const id = await f.paper({ coauthors: [{ name: 'Co', email: f.email('coauthor') }] });
        await f.claimCoauthor(id, 'coauthor');
        const kept = await f.assign(id, 'reviewer1');
        await f.review(kept, 'Kept comment');
        const revoked = await f.assign(id, 'reviewer2');
        await f.review(revoked, 'REVOKED-COMMENT');
        await db.query('UPDATE native_review_assignment SET revoked_at = clock_timestamp() WHERE id = $1', [revoked]);
        await f.review(await f.assign(id, 'reviewer3'), 'CONFLICTED-COMMENT');
        await f.conflict(id, 'reviewer3');
        const evidence = (await call('lead', `${chairUrl}/decisions/${id}`)).body.reviews;
        assert.deepEqual(evidence.map(row => [row.comments_to_authors, row.counted]).sort(),
            [['CONFLICTED-COMMENT', false], ['Kept comment', true], ['REVOKED-COMMENT', false]]);

        await decide(id);
        const [ready] = await preview([id]);
        assert.equal(ready.status, 'ready');
        assert.deepEqual(ready.content, { outcome: 'accept', message: 'Dear author', update: false,
            reviews: [{ label: 'Review 1', comments: 'Kept comment' }] });
        assert.equal(await count('native_decision_release', id), 0, 'a preview releases nothing');
        assert.equal((await release([ready]))[0].status, 'released');
        for (const actor of ['author', 'coauthor']) {
            const seen = await authorDecision(actor, id);
            assert.deepEqual(seen.body.content, ready.content);
            assert.doesNotMatch(seen.text, /SECRET|REVOKED|CONFLICTED|reviewer|recommendation|confidence|rationale/i);
        }
        const { rows: queued } = await db.query('SELECT recipient_id, email, template, variables, status FROM native_notification_outbox WHERE submission_id = $1', [id]);
        assert.deepEqual(queued.map(row => [row.recipient_id, row.email]).sort((a, b) => a[1].localeCompare(b[1])),
            [[f.actors.author, f.email('author')], [f.actors.coauthor, f.email('coauthor')]]);
        assert.ok(queued.every(row => row.status === 'held' && row.template === 'decision_released'));
        assert.doesNotMatch(JSON.stringify([queued, ready.notification]), /accept|reject|Dear author|SECRET/i);
        await release([ready]);
        assert.equal(await count('native_notification_outbox', id), 2, 'a duplicate release queues nothing');
        await assert.rejects(db.query("UPDATE native_notification_outbox SET status = 'sent' WHERE submission_id = $1", [id]), { code: '23514' });
        await f.review(kept, 'EDITED-AFTER-RELEASE', 2);
        assert.deepEqual((await authorDecision('author', id)).body.content, ready.content, 'later review edits stay private');
        for (const actor of ['listed', 'reviewer1', 'stranger', 'otherLead']) {
            assert.equal((await authorDecision(actor, id)).status, 404, actor);
        }
        assert.equal((await authorDecision('author', id, { track: 'demos' })).status, 404);
        assert.equal((await authorDecision('author', id, { draftId: f.sibling })).status, 404);
        const { rows: [view] } = await db.query('SELECT version, outcome, message_to_authors FROM native_released_decision WHERE submission_id = $1', [id]);
        assert.deepEqual(view, { version: 1, outcome: 'accept', message_to_authors: 'Dear author' });
    });

    await t.test('a release is refused when the decision, reviews, or paper changed after the preview', async () => {
        const id = await f.paper();
        const assignment = await f.assign(id, 'reviewer1');
        await f.review(assignment, 'First');
        await decide(id);
        const [old] = await preview([id]);
        await decide(id, { version: 1, message: 'Second message' });
        assert.equal((await release([old]))[0].status, 'changed');
        const [current] = await preview([id]);
        await f.review(assignment, 'Edited', 2);
        assert.equal((await release([current]))[0].status, 'changed');
        const [latest] = await preview([id]);
        await f.revise(id, 2);
        assert.equal((await release([latest]))[0].status, 'paper_changed');
        assert.equal((await preview([id]))[0].status, 'paper_changed');
        const listed = async () => (await call('lead', `${chairUrl}/decisions`)).body.find(row => row.id === id).paper_changed;
        assert.equal(await listed(), true);
        const opened = (await call('lead', `${chairUrl}/decisions/${id}`)).body;
        assert.deepEqual([opened.version, opened.decisions[0].submission_version], [2, 1]);
        assert.equal(await count('native_decision_release', id), 0);
        assert.deepEqual((await authorDecision('author', id)).body, { released_at: null, content: null });
        assert.equal((await decide(id, { version: 2, submission_version: 1 })).body.submission_version, 2, 'the server sets the paper version');
        assert.equal(await listed(), false);
        assert.equal((await release(await preview([id])))[0].status, 'released');
    });

    await t.test('batches report each paper, and duplicates release nothing twice', async () => {
        const [good, undecided, withdrawn, stale, conflicted] = await Promise.all(Array.from({ length: 5 }, () => f.paper()));
        const foreign = await f.paper({ draftId: f.sibling });
        for (const id of [good, withdrawn, stale, conflicted]) assert.equal((await decide(id)).status, 201);
        const previews = await preview([good, withdrawn, stale, conflicted]);
        await f.revise(withdrawn, 2, { status: 'withdrawn' });
        await decide(stale, { version: 1, outcome: 'reject' });
        await f.conflict(conflicted, 'lead');
        const batch = [...previews, ...[undecided, foreign, randomUUID()].map(submissionId => ({ submissionId, version: 1, contentHash: hash }))];
        const results = await release(batch);
        assert.deepEqual(results.map(row => row.status),
            ['released', 'withdrawn', 'changed', 'unavailable', 'undecided', 'unavailable', 'unavailable']);
        assert.deepEqual(Object.keys(results[5]).sort(), ['status', 'submissionId'], 'another conference reveals nothing');
        assert.equal((await release(batch))[0].status, 'already_released');
        assert.equal((await preview([good]))[0].status, 'already_released');

        const id = await f.paper();
        await decide(id);
        const ready = await preview([id]);
        const statuses = (await Promise.all(Array.from({ length: 5 }, (_, i) => release(ready, i % 2 ? 'assistant' : 'lead')))).map(rows => rows[0].status);
        assert.deepEqual(statuses.sort(), [...Array(4).fill('already_released'), 'released']);
        assert.equal(await count('native_decision_release', id), 1);
    });

    await t.test('a failure on one paper releases the others, and a retry finishes the batch', async () => {
        const ids = await Promise.all(Array.from({ length: 3 }, () => f.paper()));
        for (const id of ids) await decide(id);
        const ready = await preview(ids);
        await db.query(`CREATE FUNCTION fail_release() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
            IF NEW.submission_id = '${ids[1]}' THEN RAISE EXCEPTION 'synthetic failure'; END IF; RETURN NEW; END $$`);
        await db.query('CREATE TRIGGER fail_release BEFORE INSERT ON native_notification_outbox FOR EACH ROW EXECUTE FUNCTION fail_release()');
        try {
            assert.deepEqual((await release(ready)).map(row => row.status), ['released', 'failed', 'released']);
            assert.equal(await count('native_decision_release', ids[1]), 0, 'the failed paper is rolled back');
        } finally {
            await db.query('DROP FUNCTION fail_release CASCADE');
        }
        assert.deepEqual((await release(ready)).map(row => row.status), ['already_released', 'released', 'already_released']);
    });

    await t.test('concurrent decisions keep one and tell the other', async () => {
        const id = await f.paper();
        const outcomes = await Promise.all([decide(id), decide(id, { outcome: 'reject' }, 'assistant')]);
        assert.deepEqual(outcomes.map(row => row.status).sort(), [201, 409]);
        const requestId = randomUUID();
        const retries = await Promise.all(Array.from({ length: 4 }, () => decide(id, { requestId, version: 1 })));
        assert.deepEqual(retries.map(row => row.status).sort(), [200, 200, 200, 201]);
        assert.equal(await count('native_decision', id), 2);
    });

    await t.test('a correction needs its own release and is shown as an update', async () => {
        const id = await f.paper();
        await decide(id, { outcome: 'reject' });
        await release(await preview([id]));
        await decide(id, { version: 1, outcome: 'accept', message: 'Corrected' });
        assert.equal((await authorDecision('author', id)).body.content.outcome, 'reject');
        const [correction] = await preview([id]);
        assert.equal(correction.content.update, true);
        assert.equal((await release([correction]))[0].status, 'released');
        assert.deepEqual((await authorDecision('author', id)).body.content, correction.content);
        assert.equal(await count('native_decision_release', id), 2);
        assert.equal(correction.notification.template, 'decision_updated');
        assert.equal(await count('native_notification_outbox', id), 2, 'one row for each release');
    });

    await t.test('withdrawal stops a release but does not unpublish one', async () => {
        const id = await f.paper();
        await decide(id);
        const ready = await preview([id]);
        await release(ready);
        await f.revise(id, 2, { status: 'withdrawn' });
        assert.equal((await authorDecision('author', id)).body.content.outcome, 'accept');
        assert.equal((await decide(id, { version: 1 })).status, 409);
        assert.equal((await call('lead', `${chairUrl}/decisions/${id}`)).status, 409);
        assert.equal((await preview([id]))[0].status, 'withdrawn');
    });

    await t.test('a conflicted chair is refused on every route and sees only an author view', async () => {
        const own = await f.paper({ by: 'lead' });
        const listed = await f.paper({ coauthors: [{ name: 'Lead', email: f.email('lead') }] });
        const declared = await f.paper();
        await f.conflict(declared, 'lead');
        for (const id of [own, listed, declared]) {
            assert.equal((await call('lead', `${chairUrl}/decisions/${id}`)).status, 404);
            assert.equal((await decide(id)).status, 404);
            assert.deepEqual(await preview([id]), [{ submissionId: id, status: 'unavailable' }]);
            assert.equal((await decide(id, {}, 'assistant')).status, 201);
            const ready = await preview([id], 'assistant');
            assert.deepEqual(await release(ready), [{ submissionId: id, status: 'unavailable' }]);
            assert.equal(await count('native_decision_release', id), 0);
            assert.ok(!(await call('lead', `${chairUrl}/decisions`)).body.some(row => row.id === id));
            assert.ok((await call('assistant', `${chairUrl}/decisions`)).body.some(row => row.id === id));
            assert.equal((await release(ready, 'assistant'))[0].status, 'released');
        }
        assert.equal((await authorDecision('lead', own)).body.content.outcome, 'accept');
        assert.equal((await authorDecision('lead', listed)).status, 404);
        assert.equal((await authorDecision('lead', declared)).status, 404);
    });

    await t.test('a chair who reviews the paper sees nothing until their own review is in', async () => {
        const id = await f.paper();
        await f.review(await f.assign(id, 'reviewer1'), 'OTHER-REVIEW');
        const own = await f.assign(id, 'assistant');
        await decide(id);
        const [ready] = await preview([id]);
        const listed = (await call('assistant', `${chairUrl}/decisions`)).body.find(row => row.id === id);
        assert.deepEqual(Object.keys(listed).sort(), ['id', 'own_review_pending', 'title', 'track']);
        assert.equal((await call('assistant', `${chairUrl}/decisions/${id}`)).status, 409);
        assert.equal((await decide(id, { version: 1 }, 'assistant')).status, 409);
        assert.deepEqual((await preview([id], 'assistant')).map(row => [row.status, row.content]), [['own_review_pending', undefined]]);
        assert.equal((await release([ready], 'assistant'))[0].status, 'own_review_pending');
        await f.review(own, 'Mine');
        assert.equal((await call('assistant', `${chairUrl}/decisions/${id}`)).body.reviews.length, 2);
    });

    await t.test('IDs from another conference and revoked chairs are refused', async () => {
        const id = await f.paper();
        await decide(id);
        const foreign = `/native-chair/${f.sibling}`;
        assert.equal((await call('otherLead', `${foreign}/decisions/${id}`)).status, 404);
        assert.deepEqual((await call('otherLead', `${foreign}/decision-preview`, { submissionIds: [id] })).body, [{ submissionId: id, status: 'unavailable' }]);
        assert.deepEqual((await call('otherLead', `${foreign}/decisions`)).body.filter(row => row.id === id), []);
        await db.query("UPDATE native_chair_invitation SET status = 'revoked' WHERE accepted_by = $1", [f.actors.assistant]);
        assert.equal((await call('assistant', `${chairUrl}/decisions/${id}`)).status, 404);
        assert.equal((await call('assistant', `${chairUrl}/decision-preview`, { submissionIds: [id] })).status, 404);
    });
});
