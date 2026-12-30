import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import db from '../config/database.js';
import auth from '../middleware/auth.js';
import appModule from '../app.js';
import accessRoutes from '../routes/conferenceAccessRoutes.js';
import chairRoutes from '../routes/nativeChairRoutes.js';
import reviewerRoutes from '../routes/nativeReviewerRoutes.js';

// Native chair appointments and imported conference membership are separate grants.
// Replays the owner's staging timeline: access may return only through a new invitation.
test('revoked chair access returns only through a new invitation', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires disposable migrated PostgreSQL'
}, async t => {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' && target.port === '55439' &&
        target.pathname === '/confqual_support_trial';
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' &&
        target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || ci, 'Require a designated disposable database');

    const workspace = randomUUID();
    const factor = randomUUID();
    const signIn = (id, email) => ({ id, email, session: randomUUID() });
    const lead = signIn(randomUUID(), 'lead@example.test');
    let server;
    t.after(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM conference_invitation WHERE workspace_id = $1', [workspace]);
        await db.query('DELETE FROM conference_member_change WHERE workspace_id = $1', [workspace]);
        await db.query('DELETE FROM workspace WHERE id = $1', [workspace]);
        await db.end();
    });
    await db.query('INSERT INTO workspace (id, owner_user_id, name) VALUES ($1, $2, $3)', [workspace, lead.id, `timeline-${workspace}`]);
    await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [workspace, lead.id]);

    const app = appModule.createApp({
        authMiddleware(req, _res, next) {
            const [id, email, session] = req.get('x-test-actor').split('|');
            req.user = { sub: id, session_id: session, aal: 'aal2', amr: [{ method: 'totp' }] };
            req.authUser = { id, email, email_confirmed_at: '2026-01-01',
                app_metadata: { confqual_access_approved: true, confqual_approved_totp_factor_id: factor } };
            next();
        },
        privilegedMfaMiddleware: auth.createPrivilegedMfaMiddleware(async () => factor, async () => factor)
    });
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const call = async (actor, path, method = 'GET', body, base = '/api/conference-access') => {
        const response = await fetch(origin + base + path, {
            method, headers: { 'x-test-actor': `${actor.id}|${actor.email}|${actor.session}`, 'Content-Type': 'application/json' },
            body: body && JSON.stringify(body)
        });
        const text = await response.text();
        return { status: response.status, body: response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text };
    };
    const claim = (actor, proof) => call(actor, '/claim', 'POST', { proof }, '/api/auth/activation');

    async function newDraft(name) {
        const id = randomUUID();
        const deadline = new Date(Date.now() + 60 * 60 * 1000);
        await db.query(`INSERT INTO conference_draft (id, workspace_id, lead_user_id, name, year)
            VALUES ($1, $2, $3, $4, 2027)`, [id, workspace, lead.id, name]);
        await db.query(`INSERT INTO draft_track_policy (draft_id, track, version, deadline, time_zone, template)
            VALUES ($1, 'research', 1, $2, 'UTC', $3), ($1, 'demos', 1, $4, 'UTC', $5)`,
        [id, deadline, { admission: 'open', form: 'blind_pdf', anonymous: true },
            new Date(deadline.getTime() + 60 * 60 * 1000), { admission: 'invited', form: 'short_abstract', anonymous: false }]);
        await db.query(`INSERT INTO conference_publication (draft_id, workspace_id, name, year, research_version, demos_version)
            VALUES ($1, $2, $3, 2027, 1, 1)`, [id, workspace, name]);
        return id;
    }
    async function newPaper(draft) {
        const id = randomUUID();
        await db.query(`INSERT INTO native_submission (id, draft_id, track, policy_version, author_id)
            VALUES ($1, $2, 'research', 1, $3)`, [id, draft, randomUUID()]);
        const { rows: [file] } = await db.query(`INSERT INTO native_submission_file (submission_id, content)
            VALUES ($1, $2) RETURNING id`, [id, Buffer.from('%PDF-1.4 synthetic')]);
        await db.query(`INSERT INTO native_submission_revision
            (submission_id, version, request_id, request_hash, accepted_at, status, author_email, title, abstract, coauthors, file_id)
            VALUES ($1, 1, $2, $3, clock_timestamp(), 'submitted', 'author@example.test', 'Synthetic', 'Synthetic', '[]', $4)`,
        [id, randomUUID(), 'a'.repeat(64), file.id]);
        return id;
    }
    async function newImported(name) {
        const { rows: [{ id }] } = await db.query(`INSERT INTO conference_series (workspace_id, name, acronym)
            VALUES ($1, $2, 'TEST') RETURNING id`, [workspace, `${name}-${randomUUID()}`]);
        const { rows: [edition] } = await db.query(`INSERT INTO edition (workspace_id, conference_id, year)
            VALUES ($1, $2, 2027) RETURNING id`, [workspace, id]);
        await db.query(`INSERT INTO paper (workspace_id, edition_id, title, external_submission_id)
            VALUES ($1, $2, 'Synthetic', 1)`, [workspace, edition.id]);
        await db.query(`INSERT INTO conference_member (workspace_id, conference_id, user_id, role)
            VALUES ($1, $2, $3, 'lead_chair')`, [workspace, id, lead.id]);
        return { id, edition: edition.id };
    }
    async function inviteMember(conference, actor, role) {
        const response = await call(lead, `/${conference.id}/invitations`, 'POST', { email: actor.email, role });
        assert.ok([201, 204].includes(response.status), JSON.stringify(response.body));
        const { rows: [{ id }] } = await db.query(`SELECT id FROM conference_invitation
            WHERE conference_id = $1 AND email = $2 AND status = 'pending'`, [conference.id, actor.email]);
        return { id, proof: response.body?.activationProof?.proof };
    }
    const acceptMember = (actor, id) => call(actor, `/invitations/${id}/accept`, 'POST');
    const chairInvites = draft => `/drafts/${draft}/chair-invitations`;
    const inviteChair = async (draft, actor) => {
        const response = await call(lead, chairInvites(draft), 'POST', { email: actor.email });
        assert.equal(response.status, 201, JSON.stringify(response.body));
        return response.body;
    };
    const acceptChair = (actor, id) => call(actor, `/native-chair/invitations/${id}/accept`, 'POST');
    const nativeView = async actor => ({
        invitations: (await call(actor, '/native-chair/invitations')).body.map(row => row.status),
        conferences: (await call(actor, '/native-chair/conferences')).body.length
    });
    const nothing = { invitations: [], conferences: 0 };

    // Every mounted route under these prefixes, so a new route cannot miss this check.
    const mounted = (router, prefixes) => router.stack.filter(layer => layer.route && prefixes.some(prefix => layer.route.path.startsWith(prefix)))
        .flatMap(layer => [...new Set(layer.route.stack.map(handler => handler.method.toUpperCase()))].map(method => `${method} ${layer.route.path}`));
    const pass = (_req, _res, next) => next();
    const fill = (path, values) => path.replace(/:(\w+)/g, (_, name) => values[name] ?? assert.fail(`No value for :${name} in ${path}`));

    await t.test('owner timeline with a native chair who also joins an imported conference', async () => {
        const draft = await newDraft('Staging replay');
        const imported = await newImported('Imported replay');
        const person = signIn(randomUUID(), `person-${randomUUID()}@example.test`);
        const reviewer = signIn(randomUUID(), `reviewer-${randomUUID()}@example.test`);
        const paper = await newPaper(draft);
        const freePaper = await newPaper(draft);

        const reviewerInvites = `/drafts/${draft}/reviewer-invitations`;
        const appointed = await call(lead, reviewerInvites, 'POST', { track: 'research', email: reviewer.email });
        assert.equal((await call(reviewer, `/native-reviewers/invitations/${appointed.body.id}/accept`, 'POST')).status, 204);
        const waiting = await call(lead, reviewerInvites, 'POST', { track: 'demos', email: reviewer.email });
        const listed = (await call(lead, reviewerInvites)).body;
        const appointmentId = listed.find(row => row.id === appointed.body.id).appointment_id;
        const assignments = `/native-chair/${draft}/reviewers/research/assignments`;
        const assigned = await call(lead, assignments, 'POST', { submissionId: paper, appointmentId });
        assert.equal(assigned.status, 201);

        // A pending invitation is revoked, reissued, then accepted.
        const cancelled = await inviteChair(draft, person);
        assert.equal((await call(lead, `${chairInvites(draft)}/${cancelled.id}`, 'DELETE')).status, 204);
        assert.equal((await acceptChair(person, cancelled.id)).status, 404);
        assert.equal((await claim(person, cancelled.activationProof.proof)).status, 404);
        const first = await inviteChair(draft, person);
        assert.equal((await acceptChair(person, first.id)).status, 204);
        assert.deepEqual((await call(person, '/')).body, [], 'a native chair has no imported conference');
        const member = await inviteMember(imported, person, 'chair');
        assert.equal((await claim(person, member.proof)).status, 200);
        assert.equal((await acceptMember(person, member.id)).status, 204);
        assert.equal((await call(person, `/${imported.id}/editions/${imported.edition}`)).status, 200);

        const nativeRoutes = [
            ...mounted(chairRoutes.createNativeChairRouter({ requireCreatorMfa: pass }), ['/native-chair/:draftId', '/drafts/']),
            ...mounted(reviewerRoutes.createNativeReviewerRouter({ requireCreatorMfa: pass }), ['/native-chair/', '/drafts/'])
        ];
        const sharedRoutes = mounted(accessRoutes.createConferenceAccessRouter(pass), ['/:conferenceId/']);
        assert.ok(nativeRoutes.length >= 14 && sharedRoutes.length >= 14, `${nativeRoutes.length} native, ${sharedRoutes.length} shared`);
        const nativeValues = { draftId: draft, submissionId: paper, version: '1', track: 'research',
            assignmentId: assigned.body.id, appointmentId, invitationId: waiting.body.id };
        const sharedValues = { conferenceId: imported.id, editionId: imported.edition, id: '1',
            userId: person.id, invitationId: member.id };
        const bodies = { 'POST /native-chair/:draftId/reviewers/:track/assignments': { submissionId: freePaper, appointmentId },
            'POST /drafts/:draftId/reviewer-invitations': { track: 'demos', email: 'later@example.test' },
            'POST /drafts/:draftId/chair-invitations': { email: 'later@example.test' } };
        const denied = async (actor, routes, values, message) => {
            for (const route of routes) {
                const [method, path] = route.split(' ');
                const response = await call(actor, fill(path, values), method, method === 'GET' ? undefined : bodies[route] ?? {});
                assert.equal(response.status, 404, `${route} returned ${response.status}`);
                assert.match(response.body.error, message, route);
            }
        };
        for (const path of [`/native-chair/${draft}/submissions`, `/native-chair/${draft}/submissions/${paper}`,
            `/native-chair/${draft}/submissions/${paper}/revisions/1/file`, reviewerInvites, assignments]) {
            assert.equal((await call(person, path)).status, 200, path);
        }

        // Removing the imported membership leaves the native appointment alone.
        assert.equal((await call(lead, `/${imported.id}/members/${person.id}`, 'DELETE')).status, 204);
        const noConference = /^Conference (edition |members )?not found$/;
        await denied(person, sharedRoutes, sharedValues, noConference);
        await denied(signIn(person.id, person.email), sharedRoutes, sharedValues, noConference);
        assert.deepEqual(await nativeView(person), { invitations: ['accepted'], conferences: 1 });

        assert.equal((await call(lead, `${chairInvites(draft)}/${first.id}`, 'DELETE')).status, 204);
        const noNative = /not found|unavailable/i;
        const before = JSON.stringify((await call(lead, reviewerInvites)).body);
        for (const session of [person, signIn(person.id, person.email)]) {
            assert.deepEqual(await nativeView(session), nothing);
            await denied(session, nativeRoutes, nativeValues, noNative);
            for (const id of [cancelled.id, first.id]) assert.equal((await acceptChair(session, id)).status, 404);
            for (const { activationProof } of [cancelled, first]) assert.equal((await claim(session, activationProof.proof)).status, 404);
        }
        assert.equal(JSON.stringify((await call(lead, reviewerInvites)).body), before, 'denied requests changed nothing');
        assert.equal((await call(lead, assignments)).body.length, 1);

        // A new imported invitation is a different grant.
        const again = await inviteMember(imported, person, 'viewer');
        assert.equal((await acceptMember(person, again.id)).status, 204);
        assert.deepEqual((await call(person, '/')).body.map(row => row.role), ['viewer']);
        assert.deepEqual(await nativeView(person), nothing);
        await denied(person, nativeRoutes, nativeValues, noNative);

        // Only a new native invitation shows as pending, and only accepting it restores access.
        const fresh = await inviteChair(draft, person);
        assert.deepEqual(await nativeView(signIn(person.id, person.email)), { invitations: ['pending'], conferences: 0 });
        await denied(person, nativeRoutes, nativeValues, noNative);
        assert.equal((await acceptChair(person, fresh.id)).status, 204);
        assert.deepEqual(await nativeView(person), { invitations: ['accepted'], conferences: 1 });
        assert.equal((await acceptChair(person, fresh.id)).status, 404, 'an accepted invitation cannot be replayed');
        const { rows } = await db.query(`SELECT status, count(*)::int AS n FROM native_chair_invitation
            WHERE draft_id = $1 GROUP BY status ORDER BY status`, [draft]);
        assert.deepEqual(rows, [{ status: 'accepted', n: 1 }, { status: 'revoked', n: 2 }]);
        const { rows: [order] } = await db.query(`SELECT f.created_at > r.resolved_at AS later, f.invited_by
            FROM native_chair_invitation f, native_chair_invitation r WHERE f.id = $1 AND r.id = $2`, [fresh.id, first.id]);
        assert.deepEqual(order, { later: true, invited_by: lead.id }, 'the lead sent it after the revocation');
    });

    await t.test('revoking a chair cancels pending invitations to their earlier addresses', async () => {
        const draft = await newDraft('Earlier address');
        const id = randomUUID();
        const old = signIn(id, `old-${id}@example.test`);
        const current = signIn(id, `new-${id}@example.test`);
        const first = await inviteChair(draft, old);
        assert.equal((await acceptChair(old, first.id)).status, 204);
        assert.equal((await call(lead, `${chairInvites(draft)}/${first.id}`, 'DELETE')).status, 204);
        const second = await inviteChair(draft, current);
        assert.equal((await acceptChair(current, second.id)).status, 204);

        const extra = await inviteChair(draft, old);
        assert.equal((await acceptChair(old, extra.id)).status, 409, 'one appointment for each account');
        assert.equal((await call(lead, `${chairInvites(draft)}/${second.id}`, 'DELETE')).status, 204);
        assert.deepEqual((await call(lead, chairInvites(draft))).body, [], 'nothing is left looking pending');
        assert.deepEqual(await nativeView(old), nothing);
        assert.equal((await claim(old, extra.activationProof.proof)).status, 404);
        assert.equal((await acceptChair(old, extra.id)).status, 404);
    });

    await t.test('demotion permanently cancels an unfinished activation code', async () => {
        const imported = await newImported('Old code');
        const person = signIn(randomUUID(), `person-${randomUUID()}@example.test`);
        const { id, proof } = await inviteMember(imported, person, 'chair');
        assert.equal((await acceptMember(person, id)).status, 204);
        const change = role => call(lead, `/${imported.id}/members/${person.id}`, 'PATCH', { role });
        assert.equal((await change('viewer')).status, 204);
        assert.equal((await claim(person, proof)).status, 404);
        const promoted = await change('chair');
        assert.equal(promoted.status, 200);
        assert.equal((await claim(person, proof)).status, 404, 'promotion must not revive the older code');
        assert.equal((await claim(person, promoted.body.activationProof.proof)).status, 200);
    });

    await t.test('access depends on the lead staying a workspace admin', async () => {
        const draft = await newDraft('Lead removed');
        const person = signIn(randomUUID(), `person-${randomUUID()}@example.test`);
        assert.equal((await acceptChair(person, (await inviteChair(draft, person)).id)).status, 204);
        const setLead = role => db.query('UPDATE workspace_member SET role = $2 WHERE workspace_id = $1', [workspace, role]);
        await setLead('viewer');
        assert.deepEqual(await nativeView(person), nothing);
        assert.equal((await call(person, `/native-chair/${draft}/submissions`)).status, 404);
        await setLead('admin');
        assert.deepEqual(await nativeView(person), { invitations: ['accepted'], conferences: 1 });
    });
});
