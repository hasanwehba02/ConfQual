import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { skip, startConference } from './nativeOperationsFixture.mjs';

test('program scheduling: clashes, conflicts, publication and corrections', { skip }, async t => {
    const c = await startConference(t);
    const { db, draft, call } = c;
    const program = `/native-chair/${draft}/program`;
    const post = (path, body, actor = 'lead') => call(program + path, { method: 'POST', body, actor });
    const at = time => `2028-05-10T${time}`;

    const alpha = await c.addPaper('Alpha', { coauthors: [{ name: 'Cora Author', email: 'coauthor@example.test' }] });
    const beta = await c.addPaper('Beta', { by: 'coauthor' });
    const gamma = await c.addPaper('Gamma');
    const undecided = await c.addPaper('Undecided');
    const rejected = await c.addPaper('Rejected');
    const unreleased = await c.addPaper('Unreleased');
    const withdrawn = await c.addPaper('Withdrawn');
    const leadPaper = await c.addPaper('Lead paper', { by: 'lead' });
    for (const id of [alpha, beta, gamma, withdrawn, leadPaper]) await c.decide(id);
    await c.decide(rejected, 'reject');
    await c.decide(unreleased, 'accept', false);
    await c.withdraw(withdrawn);

    const sibling = randomUUID();
    await c.addConference(sibling, 'Sibling');
    const siblingPaper = await c.addPaper('Sibling paper', { draftId: sibling });
    await c.decide(siblingPaper);

    const hall = (await post('/rooms', { name: 'Main  Hall ' })).body;
    const annex = (await post('/rooms', { name: 'Annex' }, 'assistant')).body;
    let morning;
    let parallel;

    await t.test('every chair route needs a chair, MFA and a verified email', async () => {
        const id = randomUUID();
        for (const [method, path] of [['GET', ''], ['POST', '/rooms'], ['DELETE', `/rooms/${id}`], ['POST', '/sessions'], ['PUT', `/sessions/${id}`],
            ['DELETE', `/sessions/${id}`], ['POST', '/slots'], ['PUT', `/slots/${id}`], ['DELETE', `/slots/${id}`], ['POST', '/publication']]) {
            const body = method === 'GET' || method === 'DELETE' ? undefined : {};
            for (const actor of ['author', 'reviewer', 'outsider']) {
                assert.equal((await call(program + path, { method, body, actor })).status, 404, `${actor} ${method} ${path}`);
            }
            assert.equal((await call(program + path, { method, body, headers: { 'x-mfa': 'false' } })).status, 403, `MFA ${method} ${path}`);
            assert.equal((await call(program + path, { method, body, headers: { 'x-unverified': '1' } })).status, 403, `email ${method} ${path}`);
        }
    });

    await t.test('sessions reject a busy room, a busy session chair and bad times, naming the clash', async () => {
        assert.equal(hall.name, 'Main Hall');
        const repeated = await post('/rooms', { name: 'main hall' });
        assert.deepEqual([repeated.status, repeated.body.field], [409, 'name']);
        const created = await post('/sessions', { title: 'Morning', roomId: hall.id, chairName: 'Sam Chair', startsAt: at('09:00'), endsAt: at('10:00') });
        assert.equal(created.status, 201, created.text);
        morning = created.body.id;
        const { rows: [stored] } = await db.query('SELECT starts_at FROM native_program_session WHERE id = $1', [morning]);
        assert.equal(stored.starts_at.toISOString(), '2028-05-10T07:00:00.000Z', 'stored in UTC');

        const room = await post('/sessions', { title: 'Clash', roomId: hall.id, startsAt: at('09:59'), endsAt: at('11:00') });
        assert.deepEqual([room.status, room.body.field], [409, 'roomId']);
        assert.match(room.body.error, /Main Hall is already used by “Morning” from 2028-05-10 09:00 to 2028-05-10 10:00/);
        const chair = await post('/sessions', { title: 'Clash', roomId: annex.id, chairName: 'sam  CHAIR', startsAt: at('09:30'), endsAt: at('11:00') });
        assert.deepEqual([chair.status, chair.body.field], [409, 'chairName']);
        assert.match(chair.body.error, /already chairs “Morning”/);
        for (const [body, field] of [
            [{ startsAt: at('10:00'), endsAt: at('10:00') }, 'endsAt'],
            [{ startsAt: '2028-02-31T10:00', endsAt: at('10:00') }, 'startsAt'],
            [{ startsAt: '2028-03-26T02:30', endsAt: '2028-03-26T04:00' }, 'startsAt']
        ]) {
            const refused = await post('/sessions', { title: 'Bad time', roomId: annex.id, ...body });
            assert.deepEqual([refused.status, refused.body.field], [400, field], refused.text);
        }
        // Back to back in one room is not a clash.
        assert.equal((await post('/sessions', { title: 'Next', roomId: hall.id, chairName: 'Sam Chair', startsAt: at('10:00'), endsAt: at('11:00') })).status, 201);
        parallel = (await post('/sessions', { title: 'Parallel', roomId: annex.id, startsAt: at('09:00'), endsAt: at('10:00') })).body.id;
    });

    const slot = (submissionId, sessionId, from, to, presenter = 0, authorName = 'Ada Author') =>
        ({ submissionId, sessionId, startsAt: at(from), endsAt: at(to), presenter, authorName });
    let alphaSlot;
    await t.test('slots accept only released acceptances and reject every clash', async () => {
        for (const id of [undecided, rejected, unreleased, withdrawn, siblingPaper, randomUUID()]) {
            const refused = await post('/slots', slot(id, morning, '09:00', '09:20'));
            assert.deepEqual([refused.status, refused.body.field, refused.body.error],
                [409, 'submissionId', 'Only accepted papers that are not withdrawn can be scheduled.']);
        }
        const outside = await post('/slots', slot(alpha, morning, '09:50', '10:10'));
        assert.deepEqual([outside.status, outside.body.field], [409, 'endsAt']);
        assert.match(outside.body.error, /“Morning” runs from/);
        const unknown = await post('/slots', slot(alpha, morning, '09:00', '09:20', 2));
        assert.deepEqual([unknown.status, unknown.body.field], [400, 'presenter']);
        const created = await post('/slots', slot(alpha, morning, '09:00', '09:20', 1));
        assert.equal(created.status, 201, created.text);
        alphaSlot = created.body.id;

        const twice = await post('/slots', slot(alpha, parallel, '09:40', '10:00'));
        assert.deepEqual([twice.status, twice.body.field], [409, 'submissionId']);
        assert.match(twice.body.error, /“Alpha” is already scheduled in “Morning”/);
        // The coauthor of Alpha is the submitting author of Beta: one person, two papers.
        const busy = await post('/slots', slot(beta, parallel, '09:10', '09:30', 0, 'Cora Author'));
        assert.deepEqual([busy.status, busy.body.field], [409, 'presenter']);
        assert.match(busy.body.error, /Cora Author already presents “Alpha”/);
        assert.equal((await post('/slots', slot(beta, parallel, '09:20', '09:40', 0, 'Cora Author'))).status, 201);

        const shrink = await call(`${program}/sessions/${morning}`, { method: 'PUT',
            body: { title: 'Morning', roomId: hall.id, startsAt: at('09:10'), endsAt: at('10:00') } });
        assert.deepEqual([shrink.status, shrink.body.field], [409, 'startsAt']);
        assert.match(shrink.body.error, /“Alpha” is scheduled/);
        assert.equal((await call(`${program}/slots/${alphaSlot}`, { method: 'PUT', body: slot(alpha, morning, '09:00', '09:15', 1) })).status, 200);
        const usedRoom = await call(`${program}/rooms/${hall.id}`, { method: 'DELETE' });
        assert.match(usedRoom.body.error, /used by “Morning”/);
    });

    await t.test('concurrent requests cannot both win', async () => {
        const rooms = await Promise.all(Array.from({ length: 6 }, (_, index) =>
            post('/sessions', { title: `Race ${index}`, roomId: hall.id, startsAt: at('14:00'), endsAt: at('15:00') }, index % 2 ? 'assistant' : 'lead')));
        assert.deepEqual(rooms.map(row => row.status).sort(), [201, 409, 409, 409, 409, 409]);
        const race = rooms.find(row => row.status === 201).body.id;
        const papers = await Promise.all(Array.from({ length: 6 }, () => post('/slots', slot(gamma, race, '14:00', '14:20'))));
        assert.deepEqual(papers.map(row => row.status).sort(), [201, 409, 409, 409, 409, 409]);
    });

    await t.test('a conflicted chair can schedule their paper but sees nothing protected', async () => {
        const mine = await call(program);
        const own = mine.body.papers.find(paper => paper.id === leadPaper);
        assert.deepEqual(own, { id: leadPaper, track: 'research', title: 'Lead paper', coauthors: [], author_email: null });
        assert.equal(mine.body.papers.find(paper => paper.id === alpha).author_email, 'author@example.test');
        for (const secret of ['Undecided', 'Rejected', 'Unreleased', 'Withdrawn', 'SECRET-RATIONALE', 'Synthetic abstract', 'Sibling']) {
            assert.equal(mine.text.includes(secret), false, secret);
        }
        assert.equal((await call(`/native-chair/${draft}/submissions/${leadPaper}`)).status, 404, 'the paper itself stays closed');
        assert.equal((await post('/slots', slot(leadPaper, parallel, '09:40', '10:00', 0, 'Lee Lead'))).status, 201);
        await db.query('INSERT INTO native_submission_conflict (submission_id, account_id) VALUES ($1, $2)', [alpha, c.actors.assistant]);
        const declared = await call(program, { actor: 'assistant' });
        assert.equal(declared.body.papers.find(paper => paper.id === alpha).author_email, null);
        assert.equal(declared.text.includes('author@example.test'), true, 'other papers keep their contact');
    });

    let digest;
    await t.test('publishing is explicit, matches the preview, and stays inside the conference', async () => {
        assert.deepEqual((await call('/native-program', { actor: 'author' })).body, []);
        assert.equal((await call(`/native-program/${draft}`, { actor: 'author' })).status, 404);
        assert.equal((await post('/publication', { digest: 'stale' })).status, 409);
        const editor = (await call(program)).body;
        digest = editor.digest;
        const published = await post('/publication', { digest });
        assert.deepEqual([published.status, published.body.version], [201, 1], published.text);

        const view = await call(`/native-program/${draft}`, { actor: 'author', headers: { 'x-mfa': 'false' } });
        assert.equal(view.status, 200);
        const { version, published_at: publishedAt, ...content } = view.body;
        assert.ok(version && publishedAt);
        assert.deepEqual(content, editor.preview, 'the preview is what gets published');
        assert.equal(content.time_zone, 'Europe/Berlin');
        const paper = content.sessions.flatMap(session => session.papers).find(row => row.title === 'Alpha');
        assert.deepEqual(paper, { title: 'Alpha', authors: ['Ada Author', 'Cora Author'], presenter: 'Cora Author',
            starts_at: '2028-05-10T07:00:00.000Z', ends_at: '2028-05-10T07:15:00.000Z', starts_local: '2028-05-10T09:00', ends_local: '2028-05-10T09:15' });
        for (const secret of ['@', alpha, 'accept', 'SECRET', 'Undecided', 'Rejected', 'Unreleased', 'Withdrawn', 'Synthetic abstract']) {
            assert.equal(view.text.includes(secret), false, secret);
        }
        for (const actor of ['lead', 'assistant', 'reviewer', 'author', 'coauthor']) {
            assert.equal((await call(`/native-program/${draft}`, { actor })).status, 200, actor);
        }
        assert.equal((await call(`/native-program/${draft}`, { actor: 'outsider' })).status, 404);
        assert.deepEqual((await call('/native-program', { actor: 'outsider' })).body, []);
        assert.equal((await call(`/native-program/${sibling}`)).status, 404, 'unpublished');
        await db.query('UPDATE native_reviewer_appointment SET revoked_at = now() WHERE id = $1', [c.appointment]);
        assert.equal((await call(`/native-program/${draft}`, { actor: 'reviewer' })).status, 404, 'revoked reviewer');
    });

    await t.test('a reversed or withdrawn paper is flagged and leaves the published program at once', async () => {
        await c.decide(alpha, 'reject', false);
        assert.match((await call(`/native-program/${draft}`)).text, /Alpha/, 'an unreleased correction changes nothing');
        await c.decide(alpha, 'reject');
        await c.withdraw(beta);
        const view = await call(`/native-program/${draft}`, { actor: 'author' });
        assert.doesNotMatch(view.text, /Alpha|Beta/);
        assert.match(view.text, /Gamma/);
        const editor = (await call(program)).body;
        const flagged = editor.sessions.flatMap(session => session.slots).filter(row => !row.eligible).map(row => row.title).sort();
        assert.deepEqual(flagged, ['Alpha', 'Beta']);
        assert.doesNotMatch(JSON.stringify(editor.preview), /Alpha|Beta/);
        assert.equal(editor.published.current, false);
        assert.equal((await post('/publication', { digest })).status, 409, 'an old preview cannot be published');
        assert.equal((await post('/publication', { digest: editor.digest })).body.version, 2);
        await c.decide(alpha);
        assert.doesNotMatch((await call(`/native-program/${draft}`)).text, /Alpha/, 'restoring needs a new publication');
    });

    await t.test('removal', async () => {
        assert.equal((await call(`${program}/slots/${alphaSlot}`, { method: 'DELETE' })).status, 204);
        assert.equal((await call(`${program}/slots/${alphaSlot}`, { method: 'DELETE' })).status, 404);
        assert.equal((await call(`/native-chair/${sibling}/program/sessions/${morning}`, { method: 'DELETE' })).status, 404, 'other conference');
        assert.equal((await call(`${program}/sessions/${morning}`, { method: 'DELETE' })).status, 204);
    });
});
