import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { db, skip, startDecisionFixture } from './nativeDecisionFixture.mjs';

test('reviewers submit first, then discuss, and only then change a review', { skip }, async t => {
    const f = await startDecisionFixture(t, { deadlineInMinutes: -120 });
    const { call, chairUrl, draft } = f;
    const own = id => `/native-reviewers/${draft}/assignments/${id}`;
    const answers = recommendation => ({ recommendation, confidence: 3, comments_to_authors: `Score ${recommendation}`, comments_to_chairs: '' });
    const submit = (actor, id, draftVersion, recommendation, requestId = randomUUID()) => call(actor, `${own(id)}/review`,
        { requestId, draftVersion, submissionVersion: 1, answers: answers(recommendation) });
    const at = minutes => new Date(Date.now() + minutes * 60 * 1000).toISOString();
    let version = 0;
    const discussion = async (opensAt, closesAt, actor = 'lead') => {
        const response = await call(actor, `${chairUrl}/stages`, { track: 'research', stage: 'discussion', version, opensAt, closesAt });
        if (response.status === 200) version += 1;
        return response;
    };

    await t.test('a chair who reviews reads nothing first, and cannot change the review after reading the others', async () => {
        const id = await f.paper();
        const assignment = await f.assign(id, 'assistant');
        await f.review(await f.assign(id, 'reviewer1'), 'OTHER-REVIEW');
        await f.decide(id);
        for (const url of [`${chairUrl}/decisions/${id}`, `${chairUrl}/decisions/${id}/discussion`, `${chairUrl}/submissions/${id}/reviews`]) {
            const { status, text } = await call('assistant', url);
            assert.ok([403, 409].includes(status), url);
            assert.match(text, /Submit your own review/);
            assert.doesNotMatch(text, /OTHER-REVIEW|SECRET/);
        }
        const unrelated = await f.paper();
        assert.equal((await call('assistant', `${chairUrl}/decisions/${unrelated}`)).status, 200, 'other papers stay open');

        assert.equal((await submit('assistant', id, 0, 3)).status, 201);
        assert.match((await call('assistant', `${chairUrl}/decisions/${id}`)).text, /OTHER-REVIEW/);
        const changed = await submit('assistant', id, 1, -3);
        assert.equal(changed.status, 409);
        assert.match(changed.body.error, /discussion/);
        assert.equal((await call('assistant', `${own(id)}/review`)).body.awaiting_discussion, true);

        const extend = actor => call(actor, `${chairUrl}/review-assignments/${assignment}/extension`, { until: at(600) }, { method: 'PUT' });
        assert.equal((await call('lead', `${chairUrl}/review-deadlines/research`, { deadline: at(60) }, { method: 'PUT' })).status, 200);
        assert.equal((await extend('assistant')).status, 403, 'nor give themselves alone more time to change it');
        assert.equal((await extend('lead')).status, 200);
        await db.query('DELETE FROM native_review_deadline WHERE draft_id = $1', [draft]);
    });

    await t.test('other reviewers follow the same order, and see the discussion only once it opens', async () => {
        const id = await f.paper();
        await f.assign(id, 'reviewer1');
        await f.assign(id, 'reviewer2');
        assert.equal((await call('lead', `${chairUrl}/decisions/${id}/discussion`, { requestId: randomUUID(), body: 'FROM-CHAIR' })).status, 200);
        const requestId = randomUUID();
        assert.equal((await submit('reviewer1', id, 0, 1, requestId)).status, 201);
        const listed = async actor => (await call(actor, '/native-reviewers/discussions')).body.some(row => row.submission_id === id);
        const post = actor => call(actor, `${own(id)}/discussion`, { requestId: randomUUID(), body: 'Hello' });

        const refuse = async why => {
            assert.equal((await submit('reviewer1', id, 1, 2)).status, 409, why);
            assert.equal((await post('reviewer1')).status, 409, why);
        };
        const hidden = await call('reviewer1', `${own(id)}/discussion`);
        assert.equal(hidden.status, 409);
        assert.doesNotMatch(hidden.text, /FROM-CHAIR/);
        assert.equal(await listed('reviewer1'), false);
        await refuse('not opened');
        assert.equal((await submit('reviewer1', id, 0, 1, requestId)).status, 200, 'a retry of the first submission is still answered');
        assert.equal((await call('reviewer1', `${own(id)}/review`, { draftVersion: 1, answers: answers(2) }, { method: 'PUT' })).status, 200, 'a draft can be kept');

        for (const actor of ['reviewer1', 'author', 'stranger', 'otherLead']) assert.equal((await discussion(at(-1), at(60), actor)).status, 404, actor);
        assert.equal((await discussion(at(30), at(60))).status, 200);
        await refuse('only planned');
        assert.equal((await discussion(at(-1), at(60))).status, 200);
        assert.match((await call('reviewer1', `${own(id)}/discussion`)).text, /FROM-CHAIR/);
        assert.equal(await listed('reviewer1'), true);
        assert.equal((await post('reviewer1')).status, 200);
        assert.equal((await submit('reviewer1', id, 2, 2)).body.version, 2);
        assert.equal((await call('reviewer1', `${own(id)}/review`)).body.awaiting_discussion, false);
        assert.equal((await call('reviewer2', `${own(id)}/discussion`)).status, 404, 'not before their own review');
        assert.equal(await listed('reviewer2'), false);
        assert.equal((await submit('reviewer2', id, 0, 1)).status, 201);

        // The other track has its own discussion.
        const demo = await f.paper({ track: 'demos' });
        await f.assign(demo, 'reviewer1', { track: 'demos' });
        assert.equal((await submit('reviewer1', demo, 0, 1)).status, 201);
        assert.equal((await submit('reviewer1', demo, 1, 2)).status, 409);

        assert.equal((await discussion(at(-2), at(-1))).status, 200);
        const over = await call('reviewer1', `${own(id)}/discussion`);
        assert.deepEqual([over.status, over.body.open], [200, false], 'it stays readable');
        assert.equal((await submit('reviewer1', id, 3, 1)).status, 409);
        assert.equal((await post('reviewer1')).status, 409);
    });

    await t.test('a chair who reviews has the rights of a reviewer once the discussion is open', async () => {
        const id = await f.paper();
        await f.assign(id, 'assistant');
        assert.equal((await submit('assistant', id, 0, 1)).status, 201);
        assert.equal((await discussion(at(-1), at(60))).status, 200);
        assert.equal((await submit('assistant', id, 1, 2)).status, 201);
        await call('lead', `${chairUrl}/review-deadlines/research`, { deadline: at(60) }, { method: 'PUT' });
        await db.query("UPDATE native_review_deadline SET deadline = clock_timestamp() - INTERVAL '1 minute' WHERE draft_id = $1", [draft]);
        assert.equal((await submit('assistant', id, 2, 3)).status, 403, 'the review deadline applies to them as well');
        await db.query('DELETE FROM native_review_deadline WHERE draft_id = $1', [draft]);
    });

    await t.test('a released decision stays hidden until the own review is submitted', async () => {
        const [id, plain] = [await f.paper({ title: 'REVIEWED-BY-CHAIR' }), await f.paper({ title: 'Other accepted' })];
        const own = await f.assign(id, 'assistant');
        await f.assign(plain, 'reviewer3');
        for (const paper of [id, plain]) await f.decide(paper);
        assert.deepEqual((await f.release(await f.preview([id, plain]))).map(row => row.status), ['released', 'released']);
        const program = `${chairUrl}/program`;
        const room = (await call('lead', `${program}/rooms`, { name: 'Room' })).body;
        const session = (await call('lead', `${program}/sessions`, { title: 'Session', roomId: room.id, startsAt: '2028-05-01T09:00', endsAt: '2028-05-01T12:00' })).body;
        const slot = submissionId => ({ sessionId: session.id, submissionId, authorName: 'Author', presenter: 0, startsAt: '2028-05-01T09:00', endsAt: '2028-05-01T09:30' });
        const placed = await call('lead', `${program}/slots`, slot(id));
        assert.equal(placed.status, 201, placed.text);
        await db.query("INSERT INTO native_camera_ready (submission_id, version, content, uploaded_by) VALUES ($1, 1, '%PDF', $2)", [id, f.actors.author]);

        const read = async () => ({ program: (await call('assistant', program)).text, files: (await call('assistant', `${chairUrl}/camera-ready`)).text });
        const before = await read();
        for (const text of Object.values(before)) assert.doesNotMatch(text, new RegExp(`REVIEWED-BY-CHAIR|${id}`));
        assert.match(before.files, /Other accepted/);
        assert.equal((await call('assistant', `${chairUrl}/camera-ready/${id}/1`)).status, 404);
        assert.equal((await call('assistant', `${program}/slots`, { ...slot(id), startsAt: '2028-05-01T10:00', endsAt: '2028-05-01T10:30' })).status, 409);
        const clash = await call('assistant', `${program}/slots`, slot(plain));
        assert.equal(clash.status, 409);
        assert.doesNotMatch(clash.text, /REVIEWED-BY-CHAIR/);
        assert.equal((await call('assistant', `${program}/slots/${placed.body.id}`, undefined, { method: 'DELETE' })).status, 409);
        assert.equal((await call('assistant', `${program}/sessions/${session.id}`, undefined, { method: 'DELETE' })).status, 409);

        // Publishing keeps the paper, whoever does it.
        const { digest } = (await call('assistant', program)).body;
        assert.equal(digest, (await call('lead', program)).body.digest);
        assert.equal((await call('assistant', `${program}/publication`, { digest })).status, 201);
        assert.match((await call('lead', program)).text, /REVIEWED-BY-CHAIR/);

        const suggest = async () => (await call('assistant', `${chairUrl}/reviewers/research/suggestions`, { reviewersPerPaper: 9, maxPerReviewer: 99 })).text;
        assert.match(await suggest(), new RegExp(id), 'a missing paper would show that it was decided');
        await f.review(own, 'Mine');
        assert.doesNotMatch(await suggest(), new RegExp(id));
        const after = await read();
        for (const text of Object.values(after)) assert.match(text, /REVIEWED-BY-CHAIR/);
    });

    await t.test('reading the reviews as a chair still rules out a new assignment', async () => {
        const id = await f.paper();
        const assignment = await f.assign(id, 'assistant');
        await f.review(await f.assign(id, 'reviewer1'), 'OTHER');
        const end = actor => call(actor, `${chairUrl}/review-assignments/${assignment}`, undefined, { method: 'DELETE' });
        assert.equal((await end('assistant')).status, 403, 'they cannot end it to read the others');
        assert.equal((await end('lead')).status, 204);
        assert.equal((await call('assistant', `${chairUrl}/decisions/${id}`)).status, 200);
        const again = await call('lead', `${chairUrl}/reviewers/research/assignments`, { submissionId: id, appointmentId: await f.appoint('assistant', 'research', draft) });
        assert.equal(again.status, 409);
        assert.match(again.body.error, /could already read/);
    });
});
