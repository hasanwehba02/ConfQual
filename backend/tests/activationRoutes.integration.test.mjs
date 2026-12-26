import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import express from 'express';
import http from 'node:http';
import db from '../config/database.js';
import errorHandlerModule from '../middleware/errorHandler.js';
import activationModule from '../services/activationProofService.js';
import activationRoutesModule from '../routes/activationRoutes.js';

const { createActivationProofService } = activationModule;
const { createActivationRouter } = activationRoutesModule;
const { errorHandler } = errorHandlerModule;

test('activation proof routes bind to the live invite and exact verified session factor', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' &&
        'Requires a disposable migrated PostgreSQL database'
}, async t => {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' &&
        ((target.port === '55439' && target.pathname === '/confqual_support_trial') ||
         (target.port === '55442' && target.pathname === '/confqual_phase3_trial'));
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' &&
        target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || ci, 'Require a designated disposable database');

    const workspaceId = randomUUID();
    const leadId = randomUUID();
    const subjectId = randomUUID();
    const otherId = randomUUID();
    const sessionId = randomUUID();
    const attackerSessionId = randomUUID();
    const factorId = randomUUID();
    const workspaceName = `activation-route-${workspaceId}`;
    const inviteIds = [];
    let fixtureCreated = false;
    let server;

    t.after(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        if (fixtureCreated) {
            if (inviteIds.length) {
                await db.query('DELETE FROM trusted_user_factor WHERE activation_proof_id IN (SELECT id FROM trusted_activation_proof WHERE scope_id = ANY($1::uuid[]))', [inviteIds]);
                await db.query('DELETE FROM trusted_activation_proof WHERE scope_id = ANY($1::uuid[])', [inviteIds]);
            }
            await db.query('DELETE FROM workspace WHERE id = $1', [workspaceId]);
        }
        await db.end();
    });

    await db.query('INSERT INTO workspace (id, owner_user_id, name) VALUES ($1, $2, $3)',
        [workspaceId, leadId, workspaceName]);
    fixtureCreated = true;
    await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')",
        [workspaceId, leadId]);
    const { rows: [conference] } = await db.query(
        'INSERT INTO conference_series (workspace_id, name, acronym) VALUES ($1, $2, $3) RETURNING id',
        [workspaceId, `Activation ${workspaceId}`, `A${workspaceId.slice(0, 2)}`]
    );
    await db.query("INSERT INTO conference_member (workspace_id, conference_id, user_id, role) VALUES ($1, $2, $3, 'lead_chair')",
        [workspaceId, conference.id, leadId]);
    const { rows: [invitation] } = await db.query(`INSERT INTO conference_invitation
        (workspace_id, conference_id, email, role, invited_by, expires_at)
        VALUES ($1, $2, 'chair@example.test', 'chair', $3, clock_timestamp() + INTERVAL '1 day')
        RETURNING id`, [workspaceId, conference.id, leadId]);
    inviteIds.push(invitation.id);

    const activationService = createActivationProofService({ database: db });
    const issued = await activationService.issue({
        scopeKind: 'conference_invitation', scopeId: invitation.id,
        email: 'chair@example.test', issuerUserId: leadId,
        expiresAt: new Date(Date.now() + 30 * 60 * 1000)
    });
    const sessionFactors = new Map();
    const app = express();
    app.use(express.json());
    app.use('/api/auth/activation', (req, res, next) => {
        const token = req.get('authorization')?.slice('Bearer '.length);
        if (!['chair', 'other', 'unverified', 'aal1', 'attacker'].includes(token)) {
            return res.status(401).json({ error: 'Authentication required' });
        }
        const isChair = ['chair', 'aal1', 'attacker'].includes(token);
        const hasTotp = ['chair', 'attacker'].includes(token);
        req.user = {
            sub: isChair ? subjectId : otherId,
            session_id: token === 'attacker' ? attackerSessionId : sessionId,
            aal: hasTotp ? 'aal2' : 'aal1',
            amr: hasTotp ? [{ method: 'totp' }] : []
        };
        req.authUser = {
            id: req.user.sub,
            email: isChair ? 'chair@example.test' : 'other@example.test',
            email_confirmed_at: token === 'unverified' ? null : '2026-12-01T00:00:00Z'
        };
        next();
    }, createActivationRouter({
        database: db,
        activationService,
        getSessionFactorId: async id => sessionFactors.get(id) || null
    }));
    app.use(errorHandler);
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/auth/activation`;
    const request = (path, actor, body) => fetch(`${base}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${actor}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });

    const wrongEmail = await request('/claim', 'other', { proof: issued.proof });
    assert.equal(wrongEmail.status, 404);
    assert.deepEqual(await wrongEmail.json(), { error: 'Activation proof not found or no longer valid.' });

    const unverified = await request('/claim', 'unverified', { proof: issued.proof });
    assert.equal(unverified.status, 403);

    await db.query("UPDATE conference_member SET role = 'viewer' WHERE workspace_id = $1 AND conference_id = $2 AND user_id = $3",
        [workspaceId, conference.id, leadId]);
    assert.equal((await request('/claim', 'chair', { proof: issued.proof })).status, 404,
        'a former lead chair cannot activate a grant after losing issuer authority');
    await db.query("UPDATE conference_member SET role = 'lead_chair' WHERE workspace_id = $1 AND conference_id = $2 AND user_id = $3",
        [workspaceId, conference.id, leadId]);

    const claim = await request('/claim', 'chair', { proof: issued.proof });
    assert.equal(claim.status, 200);
    assert.deepEqual(await claim.json(), { claimed: true, alreadyClaimed: false, completed: false });
    assert.equal((await activationService.getPending(subjectId, sessionId)).length, 1);
    assert.deepEqual(await (await request('/claim', 'other', { proof: issued.proof })).json(),
        { error: 'Activation proof not found or no longer valid.' });

    // Someone who knows the password can hold a second session with their own authenticator.
    const attackerFactorId = randomUUID();
    sessionFactors.set(attackerSessionId, attackerFactorId);
    assert.equal((await request('/complete', 'attacker', { factorId: attackerFactorId })).status, 404);
    assert.equal(await activationService.getPinnedFactorId(subjectId), null);

    const noMfa = await request('/complete', 'aal1', { factorId });
    assert.equal(noMfa.status, 403);
    sessionFactors.set(sessionId, randomUUID());
    const wrongFactor = await request('/complete', 'chair', { factorId });
    assert.equal(wrongFactor.status, 403);
    sessionFactors.set(sessionId, factorId);
    const complete = await request('/complete', 'chair', { factorId });
    assert.equal(complete.status, 200);
    assert.deepEqual(await complete.json(), { completed: true });
    assert.equal(await activationService.getPinnedFactorId(subjectId), factorId);

    await db.query("UPDATE conference_invitation SET status = 'revoked', resolved_at = clock_timestamp() WHERE id = $1",
        [invitation.id]);
    assert.equal(await activationService.getPinnedFactorId(subjectId), factorId,
        'revoking an invitation must not silently unpin a completed account factor');
});
