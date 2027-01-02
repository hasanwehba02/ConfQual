import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import express from 'express';
import db from '../config/database.js';
import activation from '../routes/activationRoutes.js';
import access from '../routes/accessRequestRoutes.js';
import proofs from '../services/activationProofService.js';
import invitations from '../services/invitationEmails.js';
import handler from '../middleware/errorHandler.js';
import { createPrivilegedMfaMiddleware } from '../middleware/auth.js';

const skip = process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires disposable migrated PostgreSQL';

test('people set up their own first authenticator, never a second one, and may ask to run conferences', { skip }, async t => {
    const sessions = new Map();
    const people = new Map();
    const person = (name, change = {}) => {
        const user = { id: randomUUID(), session: randomUUID(), factor: randomUUID(), email: `${name}-${randomUUID()}@example.test`, verified: true, metadata: {}, aal2: false, ...change };
        sessions.set(user.session, user.factor);
        people.set(name, user);
        return user;
    };
    const app = express().use(express.json());
    app.use((req, _res, next) => {
        const user = people.get(req.get('x-person'));
        req.user = { sub: user.id, session_id: req.get('x-session') ?? user.session, aal: user.aal2 ? 'aal2' : 'aal1', amr: user.aal2 ? [{ method: 'totp' }] : [] };
        req.authUser = { id: user.id, email: user.email, email_confirmed_at: user.verified ? '2027-01-01' : null, app_metadata: user.metadata };
        next();
    });
    const mfa = createPrivilegedMfaMiddleware(async ({ sessionId }) => sessions.get(sessionId) ?? null);
    app.use('/activation', activation.createActivationRouter({ getSessionFactorId: async session => sessions.get(session) ?? null }));
    app.use('/requests', (req, _res, next) => { req.workspaceRole = 'viewer'; next(); }, mfa, access.createAccessRequestRouter());
    app.use(handler.errorHandler);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        const ids = [...people.values()].map(user => user.id);
        await db.query('DELETE FROM access_request WHERE user_id = ANY ($1::uuid[])', [ids]);
        await db.query('DELETE FROM workspace WHERE owner_user_id = ANY ($1::uuid[])', [ids]);
        await db.query('DELETE FROM trusted_user_factor WHERE user_id = ANY ($1::uuid[])', [ids]);
        await db.query('DELETE FROM trusted_activation_proof WHERE issuer_user_id = ANY ($1::uuid[])', [ids]);
        delete process.env.CONFQUAL_OPERATORS;
        await db.end();
    });
    const call = async (name, method, path, body, headers = {}) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, body: body && JSON.stringify(body),
            headers: { 'x-person': name, 'content-type': 'application/json', ...headers } });
        return { status: response.status, body: await response.json().catch(() => null) };
    };
    const start = (name, headers) => call(name, 'POST', '/activation/start', {}, headers);
    const complete = (name, factorId = people.get(name).factor, headers) => call(name, 'POST', '/activation/complete', { factorId }, headers);

    const author = person('author');
    assert.equal((await call('author', 'GET', '/requests/own')).status, 403, 'nothing opens without an authenticator');
    person('unverified', { verified: false });
    assert.equal((await start('unverified')).status, 403);
    person('approved', { metadata: { confqual_access_approved: true, confqual_approved_totp_factor_id: 'old' } });
    assert.equal((await start('approved')).status, 409);
    person('recovered', { metadata: { confqual_approved_totp_factor_id: null, confqual_access_approved: false } });
    person('older', { metadata: { confqual_access_approved: false } });
    assert.equal((await start('older')).status, 409);
    assert.equal((await start('recovered')).status, 409, 'recovery leaves a trace, also without a stored authenticator');

    const begun = await start('author');
    assert.deepEqual([begun.status, begun.body], [200, { started: true }], 'no code is handed out');
    assert.notEqual((await complete('author')).status, 200, 'the authenticator was not used yet');
    author.aal2 = true;
    const elsewhere = randomUUID();
    sessions.set(elsewhere, author.factor);
    assert.notEqual((await complete('author', author.factor, { 'x-session': elsewhere })).status, 200, 'another session cannot finish it');
    assert.equal((await complete('author')).status, 200);
    assert.equal((await call('author', 'GET', '/requests/own')).status, 200);
    sessions.set(elsewhere, randomUUID());
    assert.equal((await call('author', 'GET', '/requests/own', undefined, { 'x-session': elsewhere })).status, 403, 'another authenticator does not count');

    // Whoever takes over the mailbox later cannot start again, not even after the operator removed the old one.
    assert.equal((await start('author')).status, 409);
    const service = proofs.createActivationProofService();
    await service.revokeUserFactor(author.id, 'lost authenticator');
    assert.equal((await start('author')).status, 409);
    const grant = randomUUID();
    await db.query('INSERT INTO workspace (id, owner_user_id, name) VALUES ($1, $2, $3)', [grant, author.id, 'Synthetic']);
    const conference = randomUUID();
    const chair = person('chair');
    await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [grant, chair.id]);
    await db.query('INSERT INTO conference_draft (id, workspace_id, lead_user_id, name, year) VALUES ($1, $2, $3, $4, 2033)', [conference, grant, chair.id, 'Trap']);
    await db.query("INSERT INTO draft_track_policy (draft_id, track, version, deadline, time_zone, template) SELECT $1, track, 1, now() + INTERVAL '1 day', 'UTC', template::jsonb FROM (VALUES ('research', $2), ('demos', $3)) t(track, template)",
        [conference, '{"admission":"open","form":"blind_pdf","anonymous":true}', '{"admission":"invited","form":"short_abstract","anonymous":false}']);
    await db.query("INSERT INTO conference_publication (draft_id, workspace_id, name, year, research_version, demos_version) VALUES ($1, $2, 'Trap', 2033, 1, 1)", [conference, grant]);
    const { rows: [trap] } = await db.query("INSERT INTO native_chair_invitation (draft_id, email, invited_by, expires_at) VALUES ($1, $2, $3, now() + INTERVAL '1 day') RETURNING id", [conference, author.email, chair.id]);
    const code = await service.issue({ scopeKind: 'native_chair_invitation', scopeId: trap.id, email: author.email, issuerUserId: chair.id, expiresAt: new Date(Date.now() + 60_000) });
    assert.equal((await call('author', 'POST', '/activation/claim', { proof: code.proof })).status, 409, 'a chair cannot hand out a replacement');
    await db.query('DELETE FROM workspace WHERE id = $1', [grant]);
    const { proof } = await service.issue({ scopeKind: 'own_enrollment', scopeId: author.id, email: author.email, issuerUserId: author.id, expiresAt: new Date(Date.now() + 60_000) });
    person('thief');
    assert.equal((await call('thief', 'POST', '/activation/claim', { proof })).status, 404);
    assert.equal((await call('author', 'POST', '/activation/claim', { proof })).status, 200);
    assert.equal((await complete('author')).status, 200);

    const operator = person('operator', { aal2: true });
    await start('operator');
    assert.equal((await complete('operator')).status, 200);
    process.env.CONFQUAL_OPERATORS = ` ${operator.id.toUpperCase()} `;
    const ask = body => call('author', 'POST', '/requests', body);
    assert.equal((await ask({ name: ' ', organisation: 'U' })).status, 400);
    assert.equal((await ask({ name: 'A', organisation: 'U', message: 'x'.repeat(1001) })).status, 400);
    assert.equal((await ask({ name: 'Ada', organisation: 'University' })).status, 201);
    assert.equal((await ask({ name: 'Ada', organisation: 'University' })).status, 409);
    assert.deepEqual((await call('author', 'GET', '/requests/own')).body.operator, false);
    for (const [method, path] of [['GET', '/requests'], ['POST', `/requests/${randomUUID()}/approve`]]) assert.equal((await call('author', method, path)).status, 404);
    const [request] = (await call('operator', 'GET', '/requests')).body.filter(row => row.email === author.email);
    assert.equal((await call('author', 'POST', `/requests/${request.id}/approve`)).status, 404, 'nobody approves themselves');
    assert.equal((await call('operator', 'POST', `/requests/${request.id}/promote`)).status, 404);
    assert.deepEqual((await call('operator', 'POST', `/requests/${request.id}/approve`)).body, { status: 'approved', emailed: false });
    assert.equal((await call('operator', 'POST', `/requests/${request.id}/decline`)).status, 409);
    const { rows } = await db.query('SELECT role FROM workspace_member WHERE user_id = $1', [author.id]);
    assert.deepEqual(rows, [{ role: 'admin' }]);
    assert.equal((await ask({ name: 'Ada', organisation: 'University' })).status, 409, 'has access already');
});

test('an invitation is emailed without any secret, and never fails because of email', async t => {
    const query = t.mock.method(db, 'query', async () => ({ rows: [{ name: 'Example', year: 2027 }] }));
    const run = async (send, settings, status = 201) => {
        const sent = [];
        const req = { user: { sub: randomUUID() }, params: { draftId: randomUUID() }, body: { email: ' New@Example.test ' } };
        const answer = await new Promise(resolve => {
            const res = { statusCode: status, json: resolve };
            invitations.emailsInvitation('a reviewer', { send: async mail => { sent.push(mail); return send(); }, settings: () => settings })(req, res, () => res.json({ id: 1 }));
        });
        return { answer, sent };
    };
    const ready = { url: 'https://confqual.example.test' };
    const good = await run(async () => 'sent', ready);
    assert.deepEqual(good.answer, { id: 1, emailed: true });
    assert.equal(good.sent[0].to, 'new@example.test');
    assert.match(good.sent[0].text, /Example 2027 as a reviewer[\s\S]*https:\/\/confqual\.example\.test[\s\S]*new@example\.test/);
    assert.deepEqual((await run(async () => { throw new Error('down'); }, ready)).answer, { id: 1, emailed: false });
    assert.deepEqual((await run(async () => 'unclear', ready)).answer, { id: 1, emailed: false });
    assert.deepEqual(await run(async () => 'sent', null), { answer: { id: 1, emailed: false }, sent: [] });
    assert.deepEqual(await run(async () => 'sent', ready, 409), { answer: { id: 1 }, sent: [] });

    // One address gets three a day, whoever invites it, and a link in a name never travels.
    const mail = [];
    query.mock.mockImplementation(async () => ({ rows: [{ name: 'Win at https://bad.example', year: 2027 }] }));
    const invite = email => new Promise(resolve => {
        const req = { user: { sub: randomUUID() }, params: { draftId: randomUUID() }, body: { email } };
        const res = { statusCode: 201, json: resolve };
        invitations.emailsInvitation('a chair', { send: async item => { mail.push(item); return 'sent'; }, settings: () => ready })(req, res, () => res.json({}));
    });
    const results = [];
    for (let n = 0; n < 4; n += 1) results.push((await invite('often@example.test')).emailed);
    assert.deepEqual(results, [true, true, true, false]);
    assert.ok(!JSON.stringify(mail).includes('bad.example'));
});
