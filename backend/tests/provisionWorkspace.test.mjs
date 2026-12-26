import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const dbPath = require.resolve('../config/database.js');
const script = require('../scripts/provisionWorkspace.js');
const userId = '11111111-1111-4111-8111-111111111111';
const workspaceId = '22222222-2222-4222-8222-222222222222';
const env = { DATABASE_URL: 'postgres://synthetic.invalid/db' };

test('provision arguments require exactly one UUID', () => {
    assert.deepEqual(script.parseArgs([userId]), { userId });
    for (const args of [[], ['bad-id'], [userId, 'extra']]) {
        assert.throws(() => script.parseArgs(args), /Usage/);
    }
});

test('provisioning validates the Auth identity, creates/reuses its workspace, and issues one-time activation', async () => {
    let calls = 0;
    let authLookups = 0;
    const issued = [];
    const existing = { workspaceId, role: 'admin' };
    const result = await script.provisionWorkspace({
        args: [userId], env,
        isWorkspaceOwner: async (id, owner) => id === workspaceId && owner === userId,
        getAuthUser: async targetId => {
            authLookups += 1;
            assert.equal(targetId, userId);
            return { id: userId, email: 'Owner@Example.test', email_confirmed_at: '2026-12-01T00:00:00Z' };
        },
        resolveWorkspace: async user => {
            calls += 1;
            assert.deepEqual(user, { sub: userId });
            return existing;
        },
        activationService: { issue: async input => {
            issued.push(input);
            return { id: '33333333-3333-4333-8333-333333333333', proof: 'A'.repeat(43), expiresAt: input.expiresAt };
        } },
        now: () => new Date('2026-12-25T00:00:00.000Z')
    });
    assert.equal(calls, 1);
    assert.equal(authLookups, 1);
    assert.equal(result.workspaceId, workspaceId);
    assert.equal(result.role, 'admin');
    assert.equal(result.activationProof.proof, 'A'.repeat(43));
    assert.deepEqual(issued, [{
        scopeKind: 'workspace_provision',
        scopeId: workspaceId,
        email: 'owner@example.test',
        issuerUserId: userId,
        expiresAt: new Date('2026-12-25T01:00:00.000Z')
    }]);
});

test('provisioning requires database configuration before account lookup', async () => {
    let lookups = 0;
    await assert.rejects(script.provisionWorkspace({
        args: [userId], env: {}, resolveWorkspace: async () => ({}), getAuthUser: async () => { lookups += 1; }
    }), /Database configuration/);
    assert.equal(lookups, 0);
});

test('unconfirmed or mismatched Auth accounts cannot create a workspace or receive a proof', async () => {
    for (const user of [
        { id: userId, email: 'owner@example.test', email_confirmed_at: null },
        { id: '44444444-4444-4444-8444-444444444444', email: 'owner@example.test', email_confirmed_at: '2026-12-01' },
        { id: userId, email: '', email_confirmed_at: '2026-12-01' }
    ]) {
        let provisions = 0;
        let issues = 0;
        await assert.rejects(script.provisionWorkspace({
            args: [userId], env,
            isWorkspaceOwner: async () => true,
            getAuthUser: async () => user,
            resolveWorkspace: async () => { provisions += 1; return { workspaceId, role: 'admin' }; },
            activationService: { issue: async () => { issues += 1; } }
        }), /confirmed email/);
        assert.equal(provisions, 0);
        assert.equal(issues, 0);
    }
});

test('proof issuance failure leaves provisioning retriable without returning a usable activation code', async () => {
    let provisions = 0;
    await assert.rejects(script.provisionWorkspace({
        args: [userId], env,
        isWorkspaceOwner: async () => true,
        getAuthUser: async () => ({ id: userId, email: 'owner@example.test', email_confirmed_at: '2026-12-01' }),
        resolveWorkspace: async () => { provisions += 1; return { workspaceId, role: 'admin' }; },
        activationService: { issue: async () => { throw new Error('database unavailable'); } }
    }), /database unavailable/);
    assert.equal(provisions, 1);
});

test('a non-owner admin membership cannot receive a workspace-owner activation proof', async () => {
    let issues = 0;
    await assert.rejects(script.provisionWorkspace({
        args: [userId], env,
        getAuthUser: async () => ({ id: userId, email: 'owner@example.test', email_confirmed_at: '2026-12-01' }),
        resolveWorkspace: async () => ({ workspaceId, role: 'admin' }),
        isWorkspaceOwner: async () => false,
        activationService: { issue: async () => { issues += 1; } }
    }), /does not own/);
    assert.equal(issues, 0);
});

test('importing the script does not load the database module', () => {
    assert.equal(typeof script.provisionWorkspace, 'function');
    assert.equal(typeof script.parseArgs, 'function');
    assert.equal(require.cache[dbPath], undefined);
});

test('invalid arguments are rejected before the resolver can be called', async () => {
    let calls = 0;
    await assert.rejects(script.provisionWorkspace({
        args: [userId, 'extra'], env,
        resolveWorkspace: async () => { calls += 1; }
    }), /Usage/);
    assert.equal(calls, 0);
});
