import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import db from '../config/database.js';
import support from '../services/supportAccessService.js';

test('support grants enforce identity, scope, revocation and database read-only access', {
    skip: process.env.CONFQUAL_SUPPORT_TEST_DB !== 'true' && 'Requires a disposable migrated test database'
}, async () => {
    const target = new URL(process.env.DATABASE_URL);
    const localTrial = target.hostname === '127.0.0.1' && target.port === '55439' &&
        ['/confqual_support_trial', '/confqual_audit_trial'].includes(target.pathname);
    const ciTrial = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' && target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(localTrial || ciTrial, 'Integration test requires the designated disposable database');
    const workspaceId = randomUUID();
    const adminUserId = randomUUID();
    const supportUserId = randomUUID();
    let grantIds = [];
    await db.query('INSERT INTO workspace (id, owner_user_id, name) VALUES ($1, $2, $3)', [workspaceId, adminUserId, 'Synthetic support test']);
    await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [workspaceId, adminUserId]);
    try {
        const grant = await db.withWorkspace(workspaceId, () => support.createGrant({
            workspaceId, actorUserId: adminUserId,
            input: { supportUserId, supportUserEmail: 'support@example.test', expiresInMinutes: 15, scopes: ['analytics:read'] }
        }));
        grantIds.push(grant.id);
        const request = { token: grant.token, actorUserId: supportUserId, scope: 'analytics:read', method: 'GET', path: '/api/analytics' };
        assert.equal(await support.authorizeRequest({ ...request, actorUserId: randomUUID() }), null);
        assert.equal(await support.authorizeRequest({ ...request, scope: 'settings:read' }), null);
        assert.equal((await support.authorizeRequest(request)).workspaceId, workspaceId);
        const activation = await db.query(`SELECT scope_kind, scope_id, recipient_email, issuer_user_id
            FROM trusted_activation_proof WHERE scope_kind = 'support_grant' AND scope_id = $1`, [grant.id]);
        assert.deepEqual(activation.rows[0], {
            scope_kind: 'support_grant', scope_id: grant.id, recipient_email: 'support@example.test', issuer_user_id: adminUserId
        });
        await db.query("UPDATE workspace_member SET role = 'viewer' WHERE workspace_id = $1 AND user_id = $2", [workspaceId, adminUserId]);
        assert.equal(await support.authorizeRequest(request), null, 'a grant must not outlive its issuer\'s admin role');
        await db.query("UPDATE workspace_member SET role = 'admin' WHERE workspace_id = $1 AND user_id = $2", [workspaceId, adminUserId]);
        await assert.rejects(db.withReadOnlyWorkspace(workspaceId, () => db.query(
            'INSERT INTO conference_series (name, acronym) VALUES ($1, $2)', ['denied', 'D']
        )), /read-only/i);
        assert.equal(await db.withWorkspace(workspaceId, () => support.revokeGrant({ workspaceId, grantId: grant.id, actorUserId: adminUserId })), true);
        assert.equal(await support.authorizeRequest(request), null);
        const audit = await db.query('SELECT event FROM support_access_audit WHERE grant_id = $1 ORDER BY id', [grant.id]);
        assert.deepEqual(audit.rows.map(row => row.event), ['grant', 'access', 'revoke']);
        const expired = await db.withWorkspace(workspaceId, () => support.createGrant({
            workspaceId, actorUserId: adminUserId,
            input: { supportUserId, supportUserEmail: 'support@example.test', expiresInMinutes: 15, scopes: ['analytics:read'] }
        }));
        grantIds.push(expired.id);
        await db.query("UPDATE support_grant SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE id = $1", [expired.id]);
        assert.equal(await support.authorizeRequest({ ...request, token: expired.token }), null);

        await db.query('DELETE FROM support_grant WHERE id = $1', [grant.id]);
        const afterGrantDelete = await db.query('SELECT event FROM support_access_audit WHERE grant_id = $1 ORDER BY id', [grant.id]);
        assert.deepEqual(afterGrantDelete.rows.map(row => row.event), ['grant', 'access', 'revoke']);

        await db.query('DELETE FROM workspace WHERE id = $1', [workspaceId]);
        const afterWorkspaceDelete = await db.query('SELECT event FROM support_access_audit WHERE grant_id = $1 ORDER BY id', [grant.id]);
        assert.deepEqual(afterWorkspaceDelete.rows.map(row => row.event), ['grant', 'access', 'revoke']);
        const retainedInScope = await db.withWorkspace(workspaceId, () =>
            db.query('SELECT event FROM support_access_audit WHERE grant_id = $1 ORDER BY id', [grant.id]));
        assert.deepEqual(retainedInScope.rows.map(row => row.event), ['grant', 'access', 'revoke']);
        const hiddenFromOtherScope = await db.withWorkspace(randomUUID(), () =>
            db.query('SELECT id FROM support_access_audit WHERE grant_id = $1', [grant.id]));
        assert.equal(hiddenFromOtherScope.rows.length, 0);
    } finally {
        if (grantIds.length) {
            await db.query(`DELETE FROM trusted_activation_proof
                WHERE scope_kind = 'support_grant' AND scope_id = ANY($1::uuid[])`, [grantIds]);
        }
        await db.query('DELETE FROM workspace WHERE id = $1', [workspaceId]);
        await db.query('DELETE FROM support_access_audit WHERE workspace_id = $1', [workspaceId]);
        await db.end();
    }
});
