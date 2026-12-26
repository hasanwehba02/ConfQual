import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import express from 'express';
import http from 'node:http';
import db from '../config/database.js';
import workspaceService from '../services/workspaceService.js';
import supportAccess from '../services/supportAccessService.js';
import activationModule from '../services/activationProofService.js';
import activationRoutesModule from '../routes/activationRoutes.js';
import errorHandlerModule from '../middleware/errorHandler.js';
import appModule from '../app.js';
import authModule from '../middleware/auth.js';

const { createActivationProofService } = activationModule;
const { createActivationRouter } = activationRoutesModule;
const { errorHandler } = errorHandlerModule;
const { createPrivilegedMfaMiddleware } = authModule;

test('customer-authorized support grant opens identity-bound MFA activation and revokes pending proof', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' &&
        'Requires a disposable migrated PostgreSQL database'
}, async () => {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' && target.port === '55439' && target.pathname === '/confqual_support_trial';
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' &&
        target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || ci, 'Require a designated disposable database');

    const workspaceId = randomUUID();
    const adminId = randomUUID();
    const adminSessionId = randomUUID();
    const supportId = randomUUID();
    const sessionId = randomUUID();
    const factorId = randomUUID();
    const supportFactorId = randomUUID();
    const email = `support-${supportId}@example.test`;
    let server;
    let grant;
    try {
        await db.query('INSERT INTO workspace (id, owner_user_id, name) VALUES ($1, $2, $3)',
            [workspaceId, adminId, `Support activation ${workspaceId}`]);
        await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')",
            [workspaceId, adminId]);
        grant = await db.withWorkspace(workspaceId, () => supportAccess.createGrant({
            workspaceId,
            actorUserId: adminId,
            input: { supportUserId: supportId, supportUserEmail: email, expiresInMinutes: 15, scopes: ['analytics:read'] }
        }));

        const context = await workspaceService.resolveAuthContext({ sub: supportId }, {
            email,
            email_confirmed_at: new Date().toISOString()
        });
        assert.deepEqual(context, {
            workspaceId: null, role: 'viewer', conferenceOnly: true,
            accessUnavailable: false, mfaRequired: true, supportOnly: true
        });

        // A support operator who also has their own workspace must still see the live grant.
        const operator = { email, email_confirmed_at: new Date().toISOString() };
        assert.equal(await workspaceService.hasActiveSupportGrant({ sub: supportId }, operator), true);
        assert.equal(await workspaceService.hasActiveSupportGrant({ sub: randomUUID() }, operator), false);
        assert.equal(await workspaceService.hasActiveSupportGrant({ sub: supportId }, { email }), false);

        const sessionFactors = new Map();
        const activationService = createActivationProofService({ database: db });
        const adminProof = await activationService.issue({
            scopeKind: 'workspace_provision', scopeId: workspaceId,
            email: `admin-${adminId}@example.test`, issuerUserId: adminId,
            expiresAt: new Date(Date.now() + 5 * 60 * 1000)
        });
        await activationService.claim({
            scopeKind: 'workspace_provision', scopeId: workspaceId,
            email: `admin-${adminId}@example.test`, subjectUserId: adminId, sessionId: adminSessionId, proof: adminProof.proof
        });
        await activationService.complete({
            scopeKind: 'workspace_provision', scopeId: workspaceId,
            subjectUserId: adminId, sessionId: adminSessionId, factorId
        });
        const adminApp = appModule.createApp({
            authMiddleware(req, _res, next) {
                req.user = { sub: adminId, session_id: adminSessionId, aal: 'aal2', amr: [{ method: 'totp' }] };
                req.authUser = { id: adminId, email: `admin-${adminId}@example.test`,
                    app_metadata: { confqual_access_approved: false } };
                next();
            },
            workspaceMiddleware(req, _res, next) {
                req.workspaceId = workspaceId;
                req.workspaceRole = 'admin';
                return db.withWorkspace(workspaceId, () => next());
            },
            privilegedMfaMiddleware: createPrivilegedMfaMiddleware(
                async ({ sessionId: currentSessionId, userId }) => currentSessionId === adminSessionId && userId === adminId ? factorId : null,
                userId => activationService.getPinnedFactorId(userId)
            )
        });
        const gateServer = http.createServer(adminApp);
        await new Promise(resolve => gateServer.listen(0, '127.0.0.1', resolve));
        const adminResponse = await fetch(`http://127.0.0.1:${gateServer.address().port}/api/analytics/log`, {
            method: 'POST',
            headers: { authorization: 'Bearer admin', 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'test' })
        });
        await new Promise(resolve => gateServer.close(resolve));
        assert.equal(adminResponse.status, 200,
            'a DB-pinned admin without legacy metadata must pass the app gate');

        const app = express();
        app.use(express.json());
        app.use('/api/auth/activation', (req, res, next) => {
            const token = req.get('authorization')?.slice('Bearer '.length);
            if (!['support', 'other'].includes(token)) return res.status(401).end();
            const subject = token === 'support' ? supportId : randomUUID();
            req.user = { sub: subject, session_id: sessionId, aal: token === 'support' ? 'aal2' : 'aal1',
                amr: token === 'support' ? [{ method: 'totp' }] : [] };
            req.authUser = { email, email_confirmed_at: new Date().toISOString() };
            next();
        }, createActivationRouter({
            database: db,
            activationService,
            getSessionFactorId: async () => sessionFactors.get(sessionId) || null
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

        assert.equal((await request('/claim', 'other', { proof: grant.activationProof.proof })).status, 404);
        const claim = await request('/claim', 'support', { proof: grant.activationProof.proof });
        assert.equal(claim.status, 200);
        assert.equal((await activationService.getPending(supportId, sessionId)).length, 1);

        sessionFactors.set(sessionId, supportFactorId);
        const complete = await request('/complete', 'support', { factorId: supportFactorId });
        assert.equal(complete.status, 200);
        assert.equal(await activationService.getPinnedFactorId(supportId), supportFactorId);

        assert.equal(await db.withWorkspace(workspaceId, () => supportAccess.revokeGrant({
            workspaceId, grantId: grant.id, actorUserId: adminId
        })), true);
        const revokedContext = await workspaceService.resolveAuthContext({ sub: supportId }, {
            email, email_confirmed_at: new Date().toISOString()
        });
        assert.equal(revokedContext.accessUnavailable, true);
        assert.equal(await workspaceService.hasActiveSupportGrant({ sub: supportId }, operator), false);
        assert.equal(await activationService.getPinnedFactorId(supportId), supportFactorId,
            'revoking a temporary support grant must not revoke the account factor');
    } finally {
        if (server) await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM trusted_user_factor WHERE user_id = ANY($1::uuid[])', [[supportId, adminId]]);
        if (grant) await db.query("DELETE FROM trusted_activation_proof WHERE scope_kind = 'support_grant' AND scope_id = $1", [grant.id]);
        await db.query("DELETE FROM trusted_activation_proof WHERE scope_kind = 'workspace_provision' AND scope_id = $1", [workspaceId]);
        await db.query('DELETE FROM workspace WHERE id = $1', [workspaceId]);
        await db.end();
    }
});
