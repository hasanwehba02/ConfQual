import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import suggestions from '../services/reviewerSuggestions.js';
import verifier from '../scripts/verifyNativeExport.js';
import { pdf, skip, startConference } from './nativeOperationsFixture.mjs';

test('suggestions respect conflicts and limits and explain what is missing', () => {
    const paper = (id, assigned = []) => ({ id, title: id, assigned });
    const reviewer = (id, load = 0) => ({ id, email: `${id}@example.test`, load });
    const { suggestAssignments } = suggestions;
    const result = suggestAssignments({ papers: [paper('p1'), paper('p2'), paper('p3', ['r1'])], reviewers: [reviewer('r1', 1), reviewer('r2'), reviewer('r3', 2)],
        conflicts: new Set(['p1:r1']), perPaper: 1, maxLoad: 2 });
    assert.deepEqual(result.suggestions.map(row => [row.submission_id, row.appointment_id]), [['p1', 'r2'], ['p2', 'r1']]);
    assert.match(result.suggestions[0].reason, /No known conflict. Has 0 of at most 2/);
    assert.deepEqual(result.unmet, []);
    const short = suggestAssignments({ papers: [paper('p1')], reviewers: [reviewer('r1'), reviewer('r3', 2)], conflicts: new Set(['p1:r1']), perPaper: 2, maxLoad: 2 });
    assert.deepEqual(short.suggestions, []);
    assert.deepEqual(short.unmet[0], { submission_id: 'p1', title: 'p1', missing: 2, reason: 'Reviewers on this track: 2. With a conflict: 1. Already assigned: 0. At the limit: 1.' });

    // Sorting must not search all reviewers again for every comparison: with 2,000 papers that froze the server for seconds.
    let searches = 0;
    const many = Array.from({ length: 200 }, (_, n) => ({ id: `p${n * 7 % 200}`, title: '', get assigned() { searches += 1; return []; } }));
    suggestAssignments({ papers: many, reviewers: [reviewer('r1')], conflicts: new Set(), perPaper: 1, maxLoad: 100 });
    assert.ok(searches < 1000, `${searches} searches for 200 papers`);
});

test('the suggestion preview shows the bid and the expertise next to the workload', async () => {
    const elements = {};
    const element = () => ({ dataset: {}, children: [], on: {}, elements: { track: { value: 'research' }, maxPerReviewer: { value: '2' }, reviewersPerPaper: { value: '1' } },
        append(...nodes) { this.children.push(...nodes); }, replaceChildren(...nodes) { this.children = nodes; }, addEventListener(type, handler) { this.on[type] = handler; } });
    const text = node => typeof node === 'string' ? node : node.children.map(text).join('');
    const row = { submission_id: 's', appointment_id: 'a', title: 'Paper', email: 'r@example.test', reason: 'Has 0 of at most 2 papers before this one.' };
    let done;
    const context = {
        document: { getElementById: id => elements[id] ??= element(), createElement: element }, window: {},
        createPortalDialog: () => ({ openFrom() {}, run: work => { done = work(); }, send: async () => ({ unmet: [], on_hold: 0,
            suggestions: [{ ...row, bid: 'avoid', expertise: 'Graph <b>queries</b>' }, { ...row, bid: null, expertise: '' }] }) })
    };
    const source = fs.readFileSync(new URL('../public/js/operationsView.js', import.meta.url), 'utf8').replace(/^import .*$/gm, '').replaceAll('export function ', 'function ');
    vm.runInNewContext(`${source}\nwireSuggestionsView();`, context);
    elements['suggestions-form'].on.submit({ preventDefault() {} });
    await done;
    const [informed, unknown] = elements['suggestions-list'].children.map(text);
    assert.match(informed, /Has 0 of at most 2 papers before this one\. Bid: would rather not\. Expertise: Graph <b>queries<\/b>$/);
    assert.match(unknown, /Bid: none\. Expertise: not given$/);
});

test('camera-ready files, registration and assignment suggestions', { skip }, async t => {
    const c = await startConference(t);
    const { db, draft, call } = c;
    const accepted = await c.addPaper('Accepted', { coauthors: [{ name: 'Cora Author', email: 'coauthor@example.test' }] });
    const undecided = await c.addPaper('Undecided');
    await c.decide(accepted);
    await db.query('INSERT INTO native_submission_coauthor (submission_id, email, account_id) VALUES ($1, $2, $3)', [accepted, c.emails.coauthor, c.actors.coauthor]);
    const upload = async (id, version, { actor = 'author', content = pdf } = {}) => {
        const body = new FormData();
        body.append('version', String(version));
        body.append('file', new Blob([content], { type: 'application/pdf' }), 'final.pdf');
        return (await fetch(`${c.root}/native-camera-ready/${draft}/${id}`, { method: 'POST', headers: { Authorization: `Bearer ${actor}` }, body })).status;
    };
    const chair = `/native-chair/${draft}`;

    await t.test('chair routes need a chair, MFA and a verified email', async () => {
        for (const [method, path] of [['GET', '/camera-ready'], ['GET', `/camera-ready/${accepted}/1`], ['GET', '/registration'], ['PUT', '/registration'],
            ['POST', '/reviewers/research/suggestions'], ['POST', '/reviewers/research/suggestions/apply']]) {
            const body = method === 'GET' ? undefined : { capacity: 1, isOpen: true, reviewersPerPaper: 1, maxPerReviewer: 1, assignments: [{ submissionId: undecided, appointmentId: c.appointment }] };
            for (const actor of ['author', 'reviewer', 'outsider']) assert.equal((await call(chair + path, { method, body, actor })).status, 404, `${actor} ${path}`);
            assert.equal((await call(chair + path, { method, body, headers: { 'x-mfa': 'false' } })).status, 403, path);
            assert.equal((await call(chair + path, { method, body, headers: { 'x-unverified': '1' } })).status, 403, path);
        }
    });

    await t.test('only the author of an accepted paper adds versions, and history is kept', async () => {
        assert.equal(await upload(undecided, 0), 404);
        for (const actor of ['coauthor', 'reviewer', 'outsider', 'lead']) assert.equal(await upload(accepted, 0, { actor }), 404, actor);
        assert.equal(await upload(accepted, 0, { content: Buffer.from('not a pdf') }), 400);
        assert.equal(await upload(accepted, 0), 201);
        assert.deepEqual((await Promise.all([upload(accepted, 1), upload(accepted, 1)])).sort(), [201, 409]);
        const mine = (await call(`/native-camera-ready/${draft}`, { actor: 'author' })).body;
        assert.deepEqual(mine.map(row => [row.title, row.can_upload, row.versions.map(v => v.version)]), [['Accepted', true, [2, 1]]]);
        assert.equal((await call(`/native-camera-ready/${draft}`, { actor: 'coauthor' })).body[0].can_upload, false);
        assert.equal((await c.request(`/native-camera-ready/${draft}/${accepted}/1`, { actor: 'coauthor' })).status, 200);
        assert.equal((await c.request(`/native-camera-ready/${draft}/${accepted}/1`, { actor: 'reviewer' })).status, 404);
        assert.equal((await call(`${chair}/camera-ready`)).body[0].title, 'Accepted');
        assert.equal((await c.request(`${chair}/camera-ready/${accepted}/2`)).status, 200);
        await db.query('INSERT INTO native_submission_conflict (submission_id, account_id) VALUES ($1, $2)', [accepted, c.actors.assistant]);
        assert.deepEqual((await call(`${chair}/camera-ready`, { actor: 'assistant' })).body, []);
        assert.equal((await c.request(`${chair}/camera-ready/${accepted}/2`, { actor: 'assistant' })).status, 404);
        const { manifest, problems } = verifier.verifyExport(Buffer.from(await (await c.request(`/drafts/${draft}/export`)).arrayBuffer()));
        assert.deepEqual(problems, []);
        assert.equal(manifest.files.filter(file => file.source === 'native_camera_ready').length, 2);
        await c.decide(accepted, 'reject');
        assert.equal(await upload(accepted, 2), 404, 'a reversed acceptance stops uploads');
        assert.deepEqual((await call(`${chair}/camera-ready`)).body, []);
        await c.decide(accepted);
    });

    await t.test('registration is private and never exceeds its capacity', async () => {
        const own = `/native-registration/${draft}`;
        const register = actor => call(own, { method: 'POST', actor, body: { name: `Person ${actor}` } });
        assert.equal((await register('author')).body.error, 'Registration is closed.');
        assert.equal((await call(`${chair}/registration`, { method: 'PUT', body: { capacity: 2, isOpen: true } })).status, 200);
        assert.equal((await register('outsider')).status, 404);
        const race = await Promise.all(['author', 'coauthor', 'reviewer', 'assistant', 'lead'].map(register));
        assert.deepEqual(race.map(row => row.status).sort(), [201, 201, 409, 409, 409]);
        assert.ok(race.filter(row => row.status === 409).every(row => row.body.error === 'This conference is full.'));
        const list = (await call(`${chair}/registration`)).body;
        assert.equal(list.count, 2);
        assert.equal((await call(`${chair}/registration`, { method: 'PUT', body: { capacity: 1, isOpen: true } })).status, 409);
        const winner = Object.keys(c.emails).find(name => c.emails[name] === list.attendees[0].email);
        assert.equal((await register(winner)).body.error, 'You are already registered.');
        assert.equal((await call(own, { method: 'DELETE', actor: winner })).status, 204);
        assert.equal((await call(own, { method: 'DELETE', actor: winner })).status, 404);
        assert.equal((await register(winner)).status, 201, 'a cancelled place can be taken again');
        const view = (await call(own, { actor: winner })).text;
        assert.deepEqual([...new Set(view.match(/[\w.+-]+@[\w.-]+/g))], [c.emails[winner]], 'only their own registration');
    });

    await t.test('suggestions are applied only on confirmation and re-checked', async () => {
        const path = `${chair}/reviewers/research/suggestions`;
        const ask = (body, actor) => call(path, { method: 'POST', actor, body: { reviewersPerPaper: 1, maxPerReviewer: 1, ...body } });
        const apply = (assignments, maxPerReviewer = 1) => call(`${path}/apply`, { method: 'POST', body: { maxPerReviewer, assignments } });
        const count = async () => (await db.query('SELECT count(*)::int AS n FROM native_review_assignment WHERE draft_id = $1', [draft])).rows[0].n;
        assert.equal((await ask({}, 'assistant')).status, 403, 'a chair with a conflict on the track');
        assert.equal((await ask({ maxPerReviewer: 0 })).status, 400);
        const preview = (await ask()).body;
        assert.deepEqual(preview.suggestions.map(row => [row.title, row.email]), [['Undecided', 'reviewer@example.test']]);
        assert.equal(await count(), 0, 'a preview assigns nothing');
        assert.deepEqual([preview.suggestions[0].expertise, preview.suggestions[0].bid], ['', null]);
        await db.query("UPDATE native_reviewer_appointment SET expertise = 'Graph queries' WHERE id = $1", [c.appointment]);
        await db.query("INSERT INTO native_review_bid (appointment_id, submission_id, bid) VALUES ($1, $2, 'avoid'), ($1, $3, 'want')", [c.appointment, undecided, accepted]);
        const informed = (await ask()).body.suggestions;
        assert.deepEqual(informed.map(row => [row.title, row.expertise, row.bid]), [['Undecided', 'Graph queries', 'avoid']], 'the bid on this paper, not on another');

        const conflicted = await c.addPaper('Reviewer paper', { coauthors: [{ name: 'Rae', email: 'reviewer@example.test' }] });
        const again = (await ask()).body;
        assert.match(again.unmet.find(row => row.title === 'Reviewer paper').reason, /With a conflict: 1\./);
        const pair = submissionId => ({ submissionId, appointmentId: c.appointment });
        assert.equal((await apply([pair(undecided), pair(conflicted)])).status, 409, 'a conflict cannot be forced');
        const second = await c.addPaper('Second');
        assert.equal((await apply([pair(undecided), pair(second)])).status, 409, 'nor the limit');
        assert.equal((await apply([pair(randomUUID())])).status, 409);
        assert.equal(await count(), 0, 'all or nothing');
        const race = await Promise.all([apply([pair(undecided)]), apply([pair(second)])]);
        assert.deepEqual(race.map(row => row.status).sort(), [201, 409]);
        assert.equal(await count(), 1);
    });
});
