import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import db from '../config/database.js';
import auth from '../middleware/auth.js';
import appModule from '../app.js';
import verifier from '../scripts/verifyNativeExport.js';

test('subreviewer delegation', {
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
    const factor = randomUUID();
    const names = ['lead', 'assistant', 'author', 'coauthor', 'reviewer', 'second', 'helper', 'helper2', 'helper3', 'stranger'];
    const people = Object.fromEntries(names.map(name => [name, { id: randomUUID(), email: `${name}@example.test`, session: randomUUID() }]));
    const servers = [];
    let origin;
    t.after(async () => {
        for (const server of servers) await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM workspace WHERE id = $1', [workspace]);
        await db.end();
    });
    await db.query('INSERT INTO workspace (id, owner_user_id, name) VALUES ($1, $2, $3)', [workspace, people.lead.id, `delegation-${workspace}`]);
    await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [workspace, people.lead.id]);

    // Each app instance has its own request limit.
    async function serve() {
        const server = http.createServer(appModule.createApp({
            authMiddleware(req, _res, next) {
                const person = people[req.get('x-test-actor')];
                const aal2 = req.get('x-mfa') === 'true';
                req.user = { sub: person.id, session_id: person.session, aal: aal2 ? 'aal2' : 'aal1', amr: aal2 ? [{ method: 'totp' }] : [] };
                req.authUser = { id: person.id, email: person.email, email_confirmed_at: person.unverified ? null : '2026-01-01',
                    app_metadata: { confqual_access_approved: true, confqual_approved_totp_factor_id: factor } };
                next();
            },
            privilegedMfaMiddleware: auth.createPrivilegedMfaMiddleware(async () => factor, async () => factor)
        }));
        servers.push(server);
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        origin = `http://127.0.0.1:${server.address().port}`;
    }
    async function call(actor, method, path, body, { mfa = true, base = '/api/conference-access' } = {}) {
        const response = await fetch(origin + base + path, { method, body: body && JSON.stringify(body),
            headers: { 'x-test-actor': actor, 'x-mfa': String(mfa), 'Content-Type': 'application/json' } });
        const text = await response.text();
        return { status: response.status, text, body: response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text };
    }
    async function ok(...args) {
        const response = await call(...args);
        assert.ok(response.status < 300, `${args.slice(0, 3).join(' ')} returned ${response.status} ${response.text}`);
        return response.body;
    }
    const claim = (actor, proof) => call(actor, 'POST', '/claim', { proof }, { base: '/api/auth/activation' });

    async function newConference() {
        const draft = randomUUID();
        await db.query("INSERT INTO conference_draft (id, workspace_id, lead_user_id, name, year) VALUES ($1, $2, $3, $4, 2028)",
            [draft, workspace, people.lead.id, `Delegation ${draft}`]);
        await db.query(`INSERT INTO draft_track_policy (draft_id, track, version, deadline, time_zone, template)
            VALUES ($1, 'research', 1, clock_timestamp() + INTERVAL '1 hour', 'UTC', $2), ($1, 'demos', 1, clock_timestamp() + INTERVAL '2 hours', 'UTC', $3)`,
        [draft, { admission: 'open', form: 'blind_pdf', anonymous: true }, { admission: 'invited', form: 'short_abstract', anonymous: false }]);
        await db.query(`INSERT INTO conference_publication (draft_id, workspace_id, name, year, research_version, demos_version)
            VALUES ($1, $2, $3, 2028, 1, 1)`, [draft, workspace, `Delegation ${draft}`]);
        return draft;
    }
    async function newPaper(draft, { track = 'research', title = 'Blind title' } = {}) {
        const id = randomUUID();
        await db.query('INSERT INTO native_submission (id, draft_id, track, policy_version, author_id) VALUES ($1, $2, $3, 1, $4)',
            [id, draft, track, people.author.id]);
        const { rows: [file] } = await db.query('INSERT INTO native_submission_file (submission_id, content) VALUES ($1, $2) RETURNING id',
            [id, Buffer.from('%PDF-1.4 synthetic')]);
        await revise(id, 1, { title, file: file.id });
        return id;
    }
    async function revise(id, version, { title = 'Blind title', status = 'submitted', file = null, coauthors = [{ name: 'Private Coauthor', email: people.coauthor.email }] } = {}) {
        await db.query(`INSERT INTO native_submission_revision
            (submission_id, version, request_id, request_hash, accepted_at, status, author_email, title, abstract, coauthors, file_id)
            VALUES ($1, $2, $3, $4, clock_timestamp(), $5, $6, $7, 'Synthetic abstract', $8, $9)`,
        [id, version, randomUUID(), 'a'.repeat(64), status, people.author.email, title, JSON.stringify(coauthors), file]);
    }
    async function appoint(draft, name, track = 'research') {
        const { id } = await ok('lead', 'POST', `/drafts/${draft}/reviewer-invitations`, { track, email: people[name].email });
        await ok(name, 'POST', `/native-reviewers/invitations/${id}/accept`);
        return (await ok('lead', 'GET', `/drafts/${draft}/reviewer-invitations`)).find(row => row.id === id).appointment_id;
    }
    const assign = async (draft, submissionId, appointmentId, track = 'research') =>
        (await ok('lead', 'POST', `/native-chair/${draft}/reviewers/${track}/assignments`, { submissionId, appointmentId })).id;
    async function makeChair(draft, name) {
        const { id } = await ok('lead', 'POST', `/drafts/${draft}/chair-invitations`, { email: people[name].email });
        await ok(name, 'POST', `/native-chair/invitations/${id}/accept`);
        return id;
    }
    const setPolicy = (draft, perReviewer, perPaper, track = 'research') =>
        ok('lead', 'PUT', `/native-chair/${draft}/delegation-policy/${track}`, { perReviewer, perPaper });
    const own = (draft, paper) => `/native-reviewers/${draft}/assignments/${paper}/delegations`;
    const propose = (draft, paper, email, actor = 'reviewer') => call(actor, 'POST', own(draft, paper), { email });
    const chairPath = (draft, id) => `/native-chair/${draft}/delegations/${id}`;
    const approve = (draft, id, actor = 'lead') => call(actor, 'POST', `${chairPath(draft, id)}/approve`);
    const mine = '/native-subreviewers/delegations';
    const accept = (id, actor = 'helper') => call(actor, 'POST', `${mine}/${id}/accept`, undefined, { mfa: false });
    const readPaper = (id, actor = 'helper') => call(actor, 'GET', `${mine}/${id}/paper`);
    const chairRow = async (draft, id, actor = 'lead') => (await ok(actor, 'GET', `/native-chair/${draft}/delegations`)).delegations.find(row => row.id === id);
    const reviewerRow = async (draft, paper, id) => (await ok('reviewer', 'GET', own(draft, paper))).delegations.find(row => row.id === id);
    const offered = async (id, actor = 'helper') => (await ok(actor, 'GET', mine)).some(row => row.id === id);
    // Everything a subreviewer can do with an accepted delegation.
    const uses = id => [['GET', `${mine}/${id}/paper`], ['GET', `${mine}/${id}/file`],
        ['PUT', `${mine}/${id}/contribution`, { draftVersion: 0, text: 'x' }],
        ['POST', `${mine}/${id}/contribution`, { draftVersion: 0, paperVersion: 1, text: 'x' }]];
    async function shut(id, message, actor = 'helper') {
        for (const [method, path, body] of uses(id)) assert.equal((await call(actor, method, path, body)).status, 404, `${message}: ${method} ${path}`);
        assert.equal(await offered(id, actor), false, `${message}: still listed`);
    }
    // A conference with one paper, its reviewer, and delegation on.
    async function setup({ perReviewer = 2, perPaper = 2 } = {}) {
        await serve();
        const draft = await newConference();
        const paper = await newPaper(draft);
        const appointment = await appoint(draft, 'reviewer');
        const assignment = await assign(draft, paper, appointment);
        await setPolicy(draft, perReviewer, perPaper);
        return { draft, paper, appointment, assignment };
    }
    async function delegate(draft, paper, name = 'helper') {
        const proposed = await propose(draft, paper, people[name].email);
        assert.equal(proposed.status, 201, proposed.text);
        const approved = await approve(draft, proposed.body.id);
        assert.equal(approved.status, 200, approved.text);
        return { id: proposed.body.id, proof: approved.body.activationProof.proof };
    }
    async function accepted(draft, paper, name = 'helper') {
        const delegation = await delegate(draft, paper, name);
        assert.equal((await accept(delegation.id, name)).status, 204);
        return delegation;
    }

    await t.test('off by default, then proposed, approved, accepted, and contributed', async () => {
        await serve();
        const draft = await newConference();
        const paper = await newPaper(draft);
        await assign(draft, paper, await appoint(draft, 'reviewer'));
        assert.equal((await ok('reviewer', 'GET', own(draft, paper))).policy, null);
        assert.equal((await propose(draft, paper, people.helper.email)).status, 403);
        for (const limits of [{ perReviewer: 0, perPaper: 1 }, { perReviewer: 1, perPaper: 21 }, { perReviewer: 1.5, perPaper: 1 }, {}]) {
            assert.equal((await call('lead', 'PUT', `/native-chair/${draft}/delegation-policy/research`, limits)).status, 400);
        }
        assert.equal((await call('reviewer', 'PUT', `/native-chair/${draft}/delegation-policy/research`, { perReviewer: 1, perPaper: 1 })).status, 404);
        await setPolicy(draft, 1, 1);

        assert.equal((await propose(draft, paper, 'not an address')).status, 400);
        assert.equal((await propose(draft, paper, people.reviewer.email)).status, 400);
        assert.equal((await call('reviewer', 'POST', own(draft, paper), { email: people.helper.email }, { mfa: false })).status, 403);
        const proposed = await propose(draft, paper, ` ${people.helper.email.toUpperCase()} `);
        assert.equal(proposed.status, 201);
        assert.equal(proposed.body.email, people.helper.email);
        const { id } = proposed.body;
        assert.equal((await propose(draft, paper, people.helper.email)).status, 409);

        // Nothing is visible to the person before a chair approves.
        assert.deepEqual(await ok('helper', 'GET', mine), []);
        assert.equal((await accept(id)).status, 404);
        await shut(id, 'proposed');
        assert.equal((await ok('helper', 'GET', '/context', undefined, { base: '/api/auth', mfa: false })).mfaRequired, false);
        assert.equal((await approve(draft, id, 'reviewer')).status, 404, 'a reviewer cannot approve');
        assert.equal((await approve(draft, id, 'helper')).status, 404);

        const approved = await ok('lead', 'POST', `${chairPath(draft, id)}/approve`);
        assert.equal((await approve(draft, id)).status, 409, 'approved once');
        assert.ok(!JSON.stringify(await ok('reviewer', 'GET', own(draft, paper))).includes(approved.activationProof.proof));
        const context = await ok('helper', 'GET', '/context', undefined, { base: '/api/auth', mfa: false });
        assert.deepEqual([context.conferenceOnly, context.mfaRequired], [true, true]);
        const [invitation] = await ok('helper', 'GET', mine, undefined, { mfa: false });
        assert.deepEqual(Object.keys(invitation).sort(), ['contributed_at', 'expires_at', 'id', 'name', 'status', 'track', 'year']);
        assert.equal(invitation.status, 'pending');
        assert.equal((await readPaper(id)).status, 404, 'pending is not access');
        assert.equal((await accept(id, 'stranger')).status, 404);
        people.helper.unverified = true;
        assert.equal((await accept(id)).status, 403);
        delete people.helper.unverified;
        assert.equal((await claim('stranger', approved.activationProof.proof)).status, 404);
        assert.equal((await claim('helper', approved.activationProof.proof)).status, 200);
        assert.equal((await accept(id)).status, 204);
        assert.equal((await accept(id)).status, 404, 'accepted once');

        for (const [method, path, body] of uses(id)) assert.equal((await call('helper', method, path, body, { mfa: false })).status, 403, `${path} needs MFA`);
        const read = await readPaper(id);
        assert.equal(read.status, 200);
        assert.deepEqual(Object.keys(read.body).sort(), ['abstract', 'anonymous', 'contributed_at', 'contribution', 'contribution_paper_version',
            'draft', 'draft_version', 'expires_at', 'has_file', 'title', 'track', 'version']);
        assert.equal(read.body.anonymous, true);
        for (const secret of [people.author.email, people.coauthor.email, 'Private Coauthor', people.author.id, people.reviewer.email]) assert.ok(!read.text.includes(secret), secret);
        assert.match((await call('helper', 'GET', `${mine}/${id}/file`)).text, /^%PDF/);
        assert.equal((await call('stranger', 'GET', `${mine}/${id}/paper`)).status, 404);

        // The draft stays private. The submitted text goes to the reviewer and the chairs, with its author.
        const contribution = `${mine}/${id}/contribution`;
        assert.deepEqual(await ok('helper', 'PUT', contribution, { draftVersion: 0, text: 'Private draft' }), { draft_version: 1 });
        assert.deepEqual(await ok('helper', 'PUT', contribution, { draftVersion: 0, text: 'Private draft' }), { draft_version: 1 }, 'a repeated save');
        assert.equal((await call('helper', 'PUT', contribution, { draftVersion: 0, text: 'Other window' })).status, 409);
        for (const seen of [await ok('reviewer', 'GET', own(draft, paper)), await ok('lead', 'GET', `/native-chair/${draft}/delegations`)]) {
            assert.ok(!JSON.stringify(seen).includes('draft'), 'nobody sees that a draft exists');
        }
        assert.equal((await call('helper', 'POST', contribution, { draftVersion: 1, paperVersion: 1, text: '  ' })).status, 400);
        assert.equal((await call('helper', 'POST', contribution, { draftVersion: 1, paperVersion: 1, text: 'x'.repeat(20001) })).status, 400);
        assert.equal((await call('helper', 'POST', contribution, { draftVersion: 1, paperVersion: 2, text: 'Good' })).status, 409);
        const sent = await ok('helper', 'POST', contribution, { draftVersion: 1, paperVersion: 1, text: 'My contribution' });
        assert.deepEqual(await ok('helper', 'POST', contribution, { draftVersion: 1, paperVersion: 1, text: 'My contribution' }), sent, 'a repeated submission');
        for (const row of [await reviewerRow(draft, paper, id), await chairRow(draft, id)]) {
            assert.deepEqual([row.email, row.contribution, row.contribution_paper_version, row.status], [people.helper.email, 'My contribution', 1, 'accepted']);
        }
        const review = await ok('reviewer', 'GET', `/native-reviewers/${draft}/assignments/${paper}/review`);
        assert.deepEqual([review.draft, review.history], [null, []], 'a contribution is not a review');
        assert.equal((await db.query('SELECT 1 FROM native_submitted_review WHERE submission_id = $1', [paper])).rowCount, 0);

        // Turning delegation off stops it at once. Turning it on again restores it.
        await ok('lead', 'DELETE', `/native-chair/${draft}/delegation-policy/research`);
        await shut(id, 'turned off');
        await setPolicy(draft, 1, 1);
        assert.equal((await readPaper(id)).status, 200);
    });

    await t.test('refusal, decline, withdrawal, expiry, and leaving', async () => {
        const { draft, paper } = await setup();
        const first = (await propose(draft, paper, people.helper.email)).body.id;
        await ok('lead', 'DELETE', chairPath(draft, first));
        assert.equal((await reviewerRow(draft, paper, first)).status, 'refused');
        assert.equal((await approve(draft, first)).status, 404);
        assert.equal(await offered(first), false);

        const declined = await delegate(draft, paper);
        assert.equal((await call('stranger', 'POST', `${mine}/${declined.id}/decline`)).status, 404);
        await ok('helper', 'POST', `${mine}/${declined.id}/decline`);
        assert.equal((await reviewerRow(draft, paper, declined.id)).status, 'declined');
        assert.equal((await accept(declined.id)).status, 404);
        assert.equal((await claim('helper', declined.proof)).status, 404, 'its code is revoked');

        for (const [actor, path] of [['reviewer', id => `${own(draft, paper)}/${id}`], ['lead', id => chairPath(draft, id)]]) {
            const pending = await delegate(draft, paper);
            await ok(actor, 'DELETE', path(pending.id));
            assert.equal((await accept(pending.id)).status, 404);
            assert.equal((await claim('helper', pending.proof)).status, 404);
            const active = await accepted(draft, paper);
            await ok('helper', 'POST', `${mine}/${active.id}/contribution`, { draftVersion: 0, paperVersion: 1, text: `Kept after ${actor}` });
            await ok(actor, 'DELETE', path(active.id));
            await shut(active.id, `withdrawn by ${actor}`);
            assert.equal((await reviewerRow(draft, paper, active.id)).contribution, `Kept after ${actor}`);
            assert.equal((await call(actor, 'DELETE', path(active.id))).status, 404);
        }

        const left = await accepted(draft, paper);
        await ok('helper', 'POST', `${mine}/${left.id}/decline`);
        await shut(left.id, 'left');

        const late = await delegate(draft, paper);
        const expire = id => db.query("UPDATE native_review_delegation SET expires_at = clock_timestamp() - INTERVAL '1 second' WHERE id = $1", [id]);
        assert.equal(await offered(late.id), true);
        await expire(late.id);
        assert.equal(await offered(late.id), false);
        assert.equal((await accept(late.id)).status, 404);
        assert.equal((await claim('helper', late.proof)).status, 404);
        assert.equal((await reviewerRow(draft, paper, late.id)).status, 'expired');
        const again = await accepted(draft, paper);
        await expire(again.id);
        await shut(again.id, 'expired after acceptance');
    });

    await t.test('limits hold at the boundary and under concurrent requests', async () => {
        const { draft, paper, appointment } = await setup({ perReviewer: 2, perPaper: 1 });
        const other = await newPaper(draft, { title: 'Second title' });
        const third = await newPaper(draft, { title: 'Third title' });
        for (const id of [other, third]) await assign(draft, id, appointment);
        const colleague = await appoint(draft, 'second');
        for (const id of [paper, third]) await assign(draft, id, colleague);

        const race = await Promise.all(['a', 'b', 'c', 'd'].map(name => propose(draft, paper, `${name}@example.test`)));
        assert.deepEqual(race.map(response => response.status).sort(), [201, 409, 409, 409], 'one per paper');
        assert.equal((await propose(draft, paper, people.helper2.email, 'second')).status, 409, 'the paper limit covers every reviewer');
        const papers = await Promise.all([other, third].map(id => propose(draft, id, people.helper2.email)));
        assert.deepEqual(papers.map(response => response.status).sort(), [201, 409], 'two per reviewer, across papers');
        const full = papers.find(response => response.status === 409).body.error;
        assert.equal(full, race.find(response => response.status === 409).body.error, 'the message does not say which limit');

        // A finished request frees its place.
        const open = race.find(response => response.status === 201).body.id;
        await ok('lead', 'DELETE', chairPath(draft, open));
        const replacement = await propose(draft, paper, people.helper.email);
        assert.equal(replacement.status, 201);

        // Lowering a limit stops new approvals and keeps what is already approved.
        await setPolicy(draft, 1, 1);
        assert.equal((await approve(draft, replacement.body.id)).status, 200);
        const waiting = papers.find(response => response.status === 201).body.id;
        assert.equal((await approve(draft, waiting)).status, 409);
        assert.equal((await accept(replacement.body.id)).status, 204);

        // The paper goes to another reviewer: the old request no longer takes a place.
        await setPolicy(draft, 5, 1);
        const [{ id: assignment }] = (await ok('lead', 'GET', `/native-chair/${draft}/reviewers/research/assignments`))
            .filter(row => row.submission_id === paper && row.email === people.reviewer.email);
        await ok('lead', 'DELETE', `/native-chair/${draft}/review-assignments/${assignment}`);
        assert.equal((await propose(draft, paper, people.helper2.email, 'second')).status, 201);
    });

    await t.test('a reviewer cannot use a request to find out who wrote a blind paper', async () => {
        const { draft, paper } = await setup({ perReviewer: 6, perPaper: 6 });
        await makeChair(draft, 'assistant');
        await assign(draft, paper, await appoint(draft, 'second'));
        const probes = ['author', 'coauthor', 'assistant', 'second', 'stranger'];
        const answers = [];
        for (const name of probes) answers.push(await propose(draft, paper, people[name].email));
        const shape = ({ status, body }) => JSON.stringify([status, { ...body, id: 0, email: 0, proposed_at: 0 }]);
        assert.deepEqual([...new Set(answers.map(shape))], [shape(answers[4])]);
        const listed = async () => (await ok('reviewer', 'GET', own(draft, paper))).delegations.map(row => JSON.stringify({ ...row, id: 0, email: 0, proposed_at: 0 }));
        assert.equal(new Set(await listed()).size, 1);

        // Chairs learn that it cannot be approved, and not why. A refused approval changes nothing for the reviewer.
        const chairs = (await ok('lead', 'GET', `/native-chair/${draft}/delegations`)).delegations;
        const messages = new Set();
        for (const [index, name] of probes.entries()) {
            const { id } = answers[index].body;
            const blocked = name !== 'stranger';
            assert.equal(chairs.find(row => row.id === id).ineligible, blocked, name);
            if (!blocked) continue;
            const refused = await approve(draft, id);
            assert.equal(refused.status, 409, name);
            messages.add(refused.body.error);
        }
        assert.equal(messages.size, 1);
        assert.ok(!JSON.stringify(chairs).includes('Private Coauthor'));
        assert.equal(new Set(await listed()).size, 1);

        // The limits count a request the same way whoever it names.
        await setPolicy(draft, 5, 5);
        assert.equal((await propose(draft, paper, 'sixth@example.test')).status, 409);
        for (const { body } of answers) await ok('lead', 'DELETE', chairPath(draft, body.id));
        assert.equal(new Set(await listed()).size, 1, 'refusals look alike');
        for (const name of ['author', 'stranger']) {
            await setPolicy(draft, 1, 1);
            const { id } = (await propose(draft, paper, people[name].email)).body;
            assert.equal((await propose(draft, paper, 'next@example.test')).status, 409, name);
            await ok('lead', 'DELETE', chairPath(draft, id));
        }
    });

    await t.test('a conflict or another role stops approval, acceptance, and every read', async () => {
        const conflict = (paper, name) => db.query('INSERT INTO native_submission_conflict (submission_id, account_id) VALUES ($1, $2)', [paper, people[name].id]);
        const { draft, paper } = await setup({ perReviewer: 9, perPaper: 9 });

        // Known only by account, through an address used before.
        await appoint(draft, 'helper2', 'demos');
        const known = (await propose(draft, paper, people.helper2.email)).body.id;
        await conflict(paper, 'helper2');
        assert.equal((await approve(draft, known)).status, 409);

        // The conflict appears between approval and acceptance. The answer names no reason.
        const pending = await delegate(draft, paper);
        assert.equal(await offered(pending.id), true);
        await conflict(paper, 'helper');
        assert.equal(await offered(pending.id), false);
        const refused = await accept(pending.id);
        assert.deepEqual([refused.status, refused.body.error], [404, (await accept(randomUUID())).body.error]);
        assert.equal((await claim('helper', pending.proof)).status, 404);
        assert.equal((await reviewerRow(draft, paper, pending.id)).status, 'pending', 'the reviewer sees no change');

        // It appears after acceptance.
        await db.query('DELETE FROM native_submission_conflict WHERE submission_id = $1', [paper]);
        assert.equal((await accept(pending.id)).status, 204);
        assert.equal((await readPaper(pending.id)).status, 200);
        await revise(paper, 2, { coauthors: [{ name: 'Private Helper', email: people.helper.email }] });
        await shut(pending.id, 'listed as coauthor');
        assert.equal((await reviewerRow(draft, paper, pending.id)).status, 'accepted', 'the reviewer is not told');
        assert.equal((await chairRow(draft, pending.id)).ineligible, true);
        await revise(paper, 3);
        assert.equal((await readPaper(pending.id)).status, 404, 'an earlier version named them');

        // Changing the account address does not hide a conflict, and does not lose the access.
        const second = await newConference();
        const clean = await newPaper(second);
        await assign(second, clean, await appoint(second, 'reviewer'));
        await setPolicy(second, 9, 9);
        const moved = await accepted(second, clean, 'helper3');
        const address = people.helper3.email;
        people.helper3.email = 'moved@example.test';
        assert.equal((await readPaper(moved.id, 'helper3')).status, 200);
        await revise(clean, 2, { coauthors: [{ name: 'Private Helper', email: address }] });
        await shut(moved.id, 'conflict on the invited address', 'helper3');
        people.helper3.email = address;
    });

    await t.test('chairs, reviewers of the paper, and a second reviewer’s helper cannot help', async () => {
        const { draft, paper } = await setup({ perReviewer: 9, perPaper: 9 });
        const helper = await accepted(draft, paper);
        // Becoming a chair, then a reviewer of the same paper, ends the access.
        const chair = await makeChair(draft, 'helper');
        await shut(helper.id, 'became a chair');
        await ok('lead', 'DELETE', `/drafts/${draft}/chair-invitations/${chair}`);
        assert.equal((await readPaper(helper.id)).status, 200);
        const appointment = await appoint(draft, 'helper');
        assert.equal((await readPaper(helper.id)).status, 200, 'reviewing other papers is allowed');
        await assign(draft, paper, appointment);
        await shut(helper.id, 'assigned the paper');
        await ok('lead', 'DELETE', `/native-chair/${draft}/reviewer-appointments/${appointment}`);
        await shut(helper.id, 'removed as a reviewer');

        // The lead's own address is stopped, whichever chair decides.
        const lead = (await propose(draft, paper, people.lead.email)).body.id;
        assert.equal((await approve(draft, lead)).status, 409);
        await makeChair(draft, 'assistant');
        assert.equal((await approve(draft, lead, 'assistant')).status, 409, 'the lead’s address is on record');
        assert.equal((await accept(lead, 'lead')).status, 404);

        await assign(draft, paper, await appoint(draft, 'second'));
        await accepted(draft, paper, 'helper2');
        const twice = (await propose(draft, paper, people.helper2.email, 'second')).body.id;
        assert.equal((await approve(draft, twice)).status, 409);
    });

    await t.test('helping is no way around the rules that stop a manual assignment', async () => {
        const { draft, paper } = await setup({ perReviewer: 9, perPaper: 9 });
        const submit = (name, id) => ok(name, 'POST', `/native-reviewers/${draft}/assignments/${id}/review`, { requestId: randomUUID(), draftVersion: 0, submissionVersion: 1,
            answers: { recommendation: 1, confidence: 3, comments_to_authors: 'Synthetic', comments_to_chairs: '' } });
        const stopped = async (name, message) => {
            const { id } = (await propose(draft, paper, people[name].email)).body;
            assert.equal((await chairRow(draft, id)).ineligible, true, message);
            assert.equal((await approve(draft, id)).status, 409, message);
        };

        // A helper becomes a chair, a review arrives, and they are removed as chair. They may have read it.
        const helper = await accepted(draft, paper);
        const chair = await makeChair(draft, 'helper');
        await assign(draft, paper, await appoint(draft, 'second'));
        await submit('second', paper);
        assert.equal((await call('helper', 'GET', `/native-chair/${draft}/submissions/${paper}/reviews`)).status, 200);
        await ok('lead', 'DELETE', `/drafts/${draft}/chair-invitations/${chair}`);
        await shut(helper.id, 'could read a review as chair');
        await ok('lead', 'DELETE', chairPath(draft, helper.id));
        await stopped('helper', 'a removed chair');

        // A reviewer reports a possible conflict and is unassigned before anyone decides on it.
        const assignment = await assign(draft, paper, await appoint(draft, 'helper2'));
        await ok('helper2', 'POST', `/native-reviewers/${draft}/assignments/${paper}/conflict`, { certain: false, reason: 'Unsure' });
        await ok('lead', 'DELETE', `/native-chair/${draft}/review-assignments/${assignment}`);
        await stopped('helper2', 'an undecided possible conflict');
        const { possible_conflicts: [{ id }] } = await ok('lead', 'GET', `/native-chair/${draft}/submissions/${paper}/reviewer-options`);
        await ok('lead', 'POST', `/native-chair/${draft}/possible-conflicts/${id}/resolve`, { resolution: 'dismissed' });
        const { id: cleared } = (await ok('reviewer', 'GET', own(draft, paper))).delegations.find(row => row.email === people.helper2.email);
        assert.equal((await approve(draft, cleared)).status, 200, 'dismissed');
    });

    await t.test('no chains, and IDs from another paper or conference lead nowhere', async () => {
        const { draft, paper } = await setup();
        const helper = await accepted(draft, paper);
        assert.equal((await propose(draft, paper, people.helper2.email, 'helper')).status, 404);
        for (const path of [own(draft, paper), `/native-reviewers/${draft}/assignments/${paper}`, `/native-reviewers/${draft}/assignments/${paper}/file`,
            `/native-reviewers/${draft}/assignments/${paper}/review`, `/native-reviewers/${draft}/assignments/${paper}/discussion`,
            `/native-chair/${draft}/submissions/${paper}`, `/native-chair/${draft}/submissions/${paper}/reviews`, `/native-chair/${draft}/delegations`]) {
            assert.ok([403, 404].includes((await call('helper', 'GET', path)).status), path);
        }
        assert.deepEqual(await ok('helper', 'GET', `/native-reviewers/${draft}/assignments`), []);
        assert.deepEqual(await ok('helper', 'GET', '/native-reviewers/discussions'), []);

        const other = await setup();
        const elsewhere = await newPaper(draft, { title: 'Elsewhere' });
        await assign(draft, elsewhere, await appoint(draft, 'second'));
        for (const [actor, method, path] of [
            ['reviewer', 'DELETE', `${own(other.draft, other.paper)}/${helper.id}`],
            ['reviewer', 'DELETE', `${own(other.draft, paper)}/${helper.id}`],
            ['second', 'DELETE', `${own(draft, elsewhere)}/${helper.id}`],
            ['lead', 'DELETE', chairPath(other.draft, helper.id)],
            ['lead', 'POST', `${chairPath(other.draft, helper.id)}/approve`],
            ['reviewer', 'DELETE', `${own(draft, paper)}/not-an-id`],
            ['helper', 'GET', `${mine}/not-an-id/paper`]
        ]) assert.equal((await call(actor, method, path)).status, 404, `${actor} ${path}`);
        assert.equal((await propose(other.draft, paper, people.helper2.email)).status, 404);
        assert.equal((await readPaper(helper.id)).status, 200);
    });

    await t.test('access ends with the assignment, the appointment, the paper, or the conference', async () => {
        const end = {
            assignment: ({ draft, assignment }) => ok('lead', 'DELETE', `/native-chair/${draft}/review-assignments/${assignment}`),
            appointment: ({ draft, appointment }) => ok('lead', 'DELETE', `/native-chair/${draft}/reviewer-appointments/${appointment}`),
            'withdrawn paper': ({ paper }) => revise(paper, 2, { status: 'withdrawn' }),
            'conflict of the reviewer': ({ draft, paper }) => ok('reviewer', 'POST', `/native-reviewers/${draft}/assignments/${paper}/conflict`, { certain: true }),
            archive: ({ draft }) => ok('lead', 'POST', `/drafts/${draft}/archive`)
        };
        for (const [name, stop] of Object.entries(end)) {
            const conference = await setup();
            const active = await accepted(conference.draft, conference.paper);
            const pending = await delegate(conference.draft, conference.paper, 'helper2');
            await stop(conference);
            await shut(active.id, name);
            assert.equal((await accept(pending.id, 'helper2')).status, 404, name);
            assert.equal((await claim('helper2', pending.proof)).status, 404, name);
            if (name === 'assignment') {
                // Assigning the reviewer again does not revive the earlier help, but keeps it readable.
                await assign(conference.draft, conference.paper, conference.appointment);
                await shut(active.id, 'assigned again');
                assert.equal((await reviewerRow(conference.draft, conference.paper, active.id)).status, 'ended');
            }
            if (name === 'archive') {
                assert.equal((await propose(conference.draft, conference.paper, 'late@example.test')).status, 409);
                await ok('lead', 'POST', `/drafts/${conference.draft}/reopen`);
                assert.equal((await readPaper(active.id)).status, 200);
            }
        }
    });

    await t.test('which chairs may decide and read', async () => {
        const { draft, paper } = await setup({ perReviewer: 9, perPaper: 9 });
        const chair = await makeChair(draft, 'assistant');
        const helper = await accepted(draft, paper);
        await ok('helper', 'POST', `${mine}/${helper.id}/contribution`, { draftVersion: 0, paperVersion: 1, text: 'Before my review' });

        // A chair who also reviews the paper reads it only after their own review, and cannot approve their own request.
        await assign(draft, paper, await appoint(draft, 'assistant'));
        const hidden = await chairRow(draft, helper.id, 'assistant');
        assert.deepEqual([hidden.own_review_pending, hidden.contribution, hidden.contributed_at], [true, null, null]);
        const request = (await propose(draft, paper, people.helper2.email, 'assistant')).body.id;
        assert.equal((await approve(draft, request, 'assistant')).status, 403);
        await ok('assistant', 'POST', `/native-reviewers/${draft}/assignments/${paper}/review`, { requestId: randomUUID(), draftVersion: 0, submissionVersion: 1,
            answers: { recommendation: 1, confidence: 3, comments_to_authors: 'Synthetic', comments_to_chairs: '' } });
        assert.equal((await chairRow(draft, helper.id, 'assistant')).contribution, 'Before my review');

        // An invitation approved by a chair who is removed waits for a new decision.
        const waiting = (await propose(draft, paper, people.helper3.email)).body.id;
        const { body: { activationProof } } = await approve(draft, waiting, 'assistant');
        await ok('lead', 'DELETE', `/drafts/${draft}/chair-invitations/${chair}`);
        assert.equal((await reviewerRow(draft, paper, waiting)).status, 'proposed');
        assert.equal((await accept(waiting, 'helper3')).status, 404);
        assert.equal((await claim('helper3', activationProof.proof)).status, 404);
        assert.equal((await approve(draft, waiting)).status, 200);
        assert.equal((await accept(waiting, 'helper3')).status, 204);

        // A conflicted chair sees nothing and can do nothing.
        await ok('lead', 'POST', `/native-chair/${draft}/submissions/${paper}/conflict`);
        assert.deepEqual((await ok('lead', 'GET', `/native-chair/${draft}/delegations`)).delegations, []);
        assert.equal((await call('lead', 'DELETE', chairPath(draft, helper.id))).status, 404);
    });

    await t.test('the export holds a submitted contribution, but not a draft or a paper the lead cannot open', async () => {
        const { draft, paper } = await setup();
        const helper = await accepted(draft, paper);
        await ok('helper', 'POST', `${mine}/${helper.id}/contribution`, { draftVersion: 0, paperVersion: 1, text: 'EXPORTED-CONTRIBUTION' });
        await ok('helper', 'PUT', `${mine}/${helper.id}/contribution`, { draftVersion: 1, text: 'PRIVATE-DRAFT' });
        const read = async () => {
            const response = await fetch(`${origin}/api/conference-access/drafts/${draft}/export`, { headers: { 'x-test-actor': 'lead', 'x-mfa': 'true' } });
            const tar = Buffer.from(await response.arrayBuffer());
            assert.deepEqual(verifier.verifyExport(tar).problems, []);
            return tar.toString('latin1');
        };
        const first = await read();
        assert.deepEqual([first.includes('EXPORTED-CONTRIBUTION'), first.includes('PRIVATE-DRAFT')], [true, false]);
        await ok('lead', 'POST', `/native-chair/${draft}/submissions/${paper}/conflict`);
        assert.equal((await read()).includes(people.helper.email), false, 'a conflicted lead gets nothing about it');
    });

    await t.test('an open track shows its authors, as it does to a reviewer', async () => {
        await serve();
        const draft = await newConference();
        const paper = await newPaper(draft, { track: 'demos', title: 'Open demo' });
        await assign(draft, paper, await appoint(draft, 'reviewer', 'demos'), 'demos');
        await setPolicy(draft, 1, 1);
        assert.equal((await propose(draft, paper, people.helper.email)).status, 403, 'each track is set on its own');
        await setPolicy(draft, 1, 1, 'demos');
        const { id } = await accepted(draft, paper);
        const read = await readPaper(id);
        assert.deepEqual([read.body.anonymous, read.body.author_email], [false, people.author.email]);
    });

    await t.test('the records are private to the server', async () => {
        const { rows } = await db.query(`SELECT r.rolname, c.relname FROM pg_roles r CROSS JOIN pg_class c
            WHERE r.rolname IN ('confqual_app', 'anon', 'authenticated', 'service_role') AND c.relname IN ('native_delegation_policy', 'native_review_delegation')
            AND (has_any_column_privilege(r.oid, c.oid, 'SELECT, INSERT, UPDATE') OR has_table_privilege(r.oid, c.oid, 'DELETE'))`);
        assert.deepEqual(rows, []);
    });
});
