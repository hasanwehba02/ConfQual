import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import appModule from '../app.js';
import db from '../config/database.js';
import auth from '../middleware/auth.js';

const { createPrivilegedMfaMiddleware } = auth;

test('unapproved conference users get only identity-bound access and chair grants still require the pinned factor', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' &&
        'Requires a disposable migrated PostgreSQL database'
}, async t => {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' && target.port === '55439' &&
        target.pathname === '/confqual_support_trial';
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' &&
        target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || ci, 'Require a designated disposable database');

    const workspaceId = randomUUID();
    const leadId = randomUUID();
    const viewerId = randomUUID();
    const chairId = randomUUID();
    const unactivatedChairId = randomUUID();
    const outsiderId = randomUUID();
    const expiredId = randomUUID();
    const revokedId = randomUUID();
    const viewerSessionId = randomUUID();
    const chairSessionId = randomUUID();
    const outsiderSessionId = randomUUID();
    const pinnedFactorId = randomUUID();
    let fixtureCreated = false;
    let server;

    t.after(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        if (fixtureCreated) await db.query('DELETE FROM workspace WHERE id = $1', [workspaceId]);
        await db.end();
    });

    await db.query('INSERT INTO workspace (id, owner_user_id, name) VALUES ($1, $2, $3)',
        [workspaceId, leadId, `access-setup-${workspaceId}`]);
    fixtureCreated = true;
    await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')",
        [workspaceId, leadId]);

    async function createConference(name, acronym) {
        const { rows: [conference] } = await db.query(
            'INSERT INTO conference_series (workspace_id, name, acronym) VALUES ($1, $2, $3) RETURNING id',
            [workspaceId, `${name}-${workspaceId}`, acronym]
        );
        await db.query(`INSERT INTO conference_member (workspace_id, conference_id, user_id, role)
            VALUES ($1, $2, $3, 'lead_chair')`, [workspaceId, conference.id, leadId]);
        return conference.id;
    }

    const grantedConferenceId = await createConference('granted', 'GRT');
    const siblingConferenceId = await createConference('sibling', 'SIB');

    const { rows: [viewerInvitation] } = await db.query(`INSERT INTO conference_invitation
        (workspace_id, conference_id, email, role, invited_by, expires_at)
        VALUES ($1, $2, 'viewer@example.test', 'viewer', $3, clock_timestamp() + INTERVAL '1 day')
        RETURNING id`, [workspaceId, grantedConferenceId, leadId]);
    const { rows: [expiredInvitation] } = await db.query(`INSERT INTO conference_invitation
        (workspace_id, conference_id, email, role, invited_by, expires_at)
        VALUES ($1, $2, 'expired@example.test', 'viewer', $3, clock_timestamp() - INTERVAL '1 second')
        RETURNING id`, [workspaceId, grantedConferenceId, leadId]);
    const { rows: [revokedInvitation] } = await db.query(`INSERT INTO conference_invitation
        (workspace_id, conference_id, email, role, invited_by, expires_at)
        VALUES ($1, $2, 'revoked@example.test', 'viewer', $3, clock_timestamp() + INTERVAL '1 day')
        RETURNING id`, [workspaceId, grantedConferenceId, leadId]);
    await db.query(`UPDATE conference_invitation SET status = 'revoked', resolved_at = clock_timestamp()
        WHERE id = $1`, [revokedInvitation.id]);

    const { rows: [chairInvitation] } = await db.query(`INSERT INTO conference_invitation
        (workspace_id, conference_id, email, role, invited_by, expires_at)
        VALUES ($1, $2, 'chair@example.test', 'chair', $3, clock_timestamp() + INTERVAL '1 day')
        RETURNING id`, [workspaceId, grantedConferenceId, leadId]);
    const { rows: [unactivatedChairInvitation] } = await db.query(`INSERT INTO conference_invitation
        (workspace_id, conference_id, email, role, invited_by, expires_at)
        VALUES ($1, $2, 'unactivated-chair@example.test', 'chair', $3, clock_timestamp() + INTERVAL '1 day')
        RETURNING id`, [workspaceId, grantedConferenceId, leadId]);

    const activeSessionFactors = new Map();
    const privilegedMfaMiddleware = createPrivilegedMfaMiddleware(({ sessionId, userId }) =>
        activeSessionFactors.get(`${sessionId}:${userId}`) || null,
    userId => userId === unactivatedChairId ? null : pinnedFactorId);
    const actors = {
        viewer: { id: viewerId, email: 'viewer@example.test', sessionId: viewerSessionId },
        chair: { id: chairId, email: 'chair@example.test', sessionId: chairSessionId },
        unactivatedChair: { id: unactivatedChairId, email: 'unactivated-chair@example.test', sessionId: randomUUID() },
        outsider: { id: outsiderId, email: 'other@example.test', sessionId: outsiderSessionId },
        expired: { id: expiredId, email: 'expired@example.test', sessionId: randomUUID() },
        revoked: { id: revokedId, email: 'revoked@example.test', sessionId: randomUUID() }
    };
    const app = appModule.createApp({
        privilegedMfaMiddleware,
        authMiddleware(req, res, next) {
            const token = req.get('authorization')?.match(/^Bearer (viewer|chair|unactivatedChair|outsider|expired|revoked)$/)?.[1];
            if (!token) return res.status(401).json({ error: 'Authentication required' });
            const actor = actors[token];
            const hasTotp = req.get('x-test-totp') === 'true';
            const factor = req.get('x-test-factor');
            if (hasTotp && (factor === 'pinned' || factor === 'other')) {
                activeSessionFactors.set(`${actor.sessionId}:${actor.id}`,
                    factor === 'pinned' ? pinnedFactorId : randomUUID());
            } else {
                activeSessionFactors.delete(`${actor.sessionId}:${actor.id}`);
            }
            req.user = {
                sub: actor.id,
                session_id: actor.sessionId,
                aal: hasTotp ? 'aal2' : 'aal1',
                amr: hasTotp ? [{ method: 'totp' }] : []
            };
            req.authUser = {
                id: actor.id,
                email: actor.email,
                email_confirmed_at: '2026-12-01T00:00:00Z',
                app_metadata: {
                    confqual_access_approved: false,
                    confqual_approved_totp_factor_id: null
                }
            };
            next();
        }
    });
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/conference-access`;
    const request = (path, actor, extraHeaders = {}, options = {}) => fetch(`${base}${path}`, {
        method: options.method || 'GET',
        headers: { authorization: `Bearer ${actor}`, ...(actor !== 'chair' && { 'x-test-totp': 'true', 'x-test-factor': 'pinned' }), ...extraHeaders },
        ...(options.body ? { body: JSON.stringify(options.body) } : {})
    });

    const invitations = await request('/invitations', 'viewer');
    assert.equal(invitations.status, 200);
    assert.deepEqual((await invitations.json()).map(invite => invite.id), [viewerInvitation.id]);
    assert.deepEqual(await (await request('/invitations', 'outsider')).json(), []);
    assert.equal((await fetch(`${base}/`, { headers: { authorization: 'Bearer unknown' } })).status, 401);
    assert.equal((await request(`/invitations/${viewerInvitation.id}/accept`, 'outsider', {}, { method: 'POST' })).status, 404);
    assert.equal((await request(`/invitations/${expiredInvitation.id}/accept`, 'expired', {}, { method: 'POST' })).status, 404);
    assert.equal((await request(`/invitations/${revokedInvitation.id}/accept`, 'revoked', {}, { method: 'POST' })).status, 404);

    const viewerAccepted = await request(`/invitations/${viewerInvitation.id}/accept`, 'viewer', {}, { method: 'POST' });
    assert.equal(viewerAccepted.status, 204);
    const grants = await request('/', 'viewer');
    assert.equal(grants.status, 200);
    assert.deepEqual(await grants.json(), [
        { id: grantedConferenceId, name: `granted-${workspaceId}`, short_name: 'GRT', role: 'viewer' }
    ]);
    assert.equal((await request(`/${siblingConferenceId}/editions`, 'viewer')).status, 404);
    assert.equal((await request(`/${grantedConferenceId}/editions`, 'outsider')).status, 404);

    const accepted = await request(`/invitations/${chairInvitation.id}/accept`, 'chair', { 'x-test-totp': 'true', 'x-test-factor': 'pinned' }, { method: 'POST' });
    assert.equal(accepted.status, 204);
    assert.equal((await request('/', 'chair')).status, 403);
    assert.equal((await request('/', 'chair', { 'x-test-totp': 'true', 'x-test-factor': 'other' })).status, 403);

    const pinned = await request('/', 'chair', { 'x-test-totp': 'true', 'x-test-factor': 'pinned' });
    assert.equal(pinned.status, 200);
    assert.deepEqual((await pinned.json()).map(grant => [grant.id, grant.role]), [[grantedConferenceId, 'chair']]);

    assert.equal((await request(`/invitations/${unactivatedChairInvitation.id}/accept`, 'unactivatedChair', {}, { method: 'POST' })).status, 403, 'an invitation needs an approved authenticator');
    assert.equal((await request('/', 'unactivatedChair')).status, 403);
    assert.equal((await request('/', 'unactivatedChair', { 'x-test-totp': 'true', 'x-test-factor': 'pinned' })).status, 403);
});
