import test from 'node:test';
import assert from 'node:assert/strict';
import workspaceModule from '../middleware/workspace.js';
import db from '../config/database.js';
import authModule from '../middleware/auth.js';
import workspaceService from '../services/workspaceService.js';

const { createWorkspaceMiddleware, resolveWorkspaceAccess } = workspaceModule;
const { requireRole } = authModule;

function response() {
    return {
        statusCode: 200,
        body: undefined,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(body) {
            this.body = body;
            return this;
        }
    };
}

test('workspace middleware resolves user membership and runs request inside workspace context', async () => {
    const req = { user: { sub: 'user-alice', email: 'alice@example.com' } };
    const res = response();
    const middleware = createWorkspaceMiddleware(async (user) => {
        assert.equal(user.sub, 'user-alice');
        return { workspaceId: '11111111-1111-4111-8111-111111111111', role: 'admin' };
    });

    let contextWorkspaceId;
    await middleware(req, res, () => {
        contextWorkspaceId = db.getWorkspaceId();
    });

    assert.equal(req.workspaceId, '11111111-1111-4111-8111-111111111111');
    assert.equal(req.workspaceRole, 'admin');
    assert.equal(contextWorkspaceId, req.workspaceId);
});

test('workspace role overrides global token role', () => {
    const req = {
        user: { sub: 'user-alice', app_metadata: { role: 'admin' } },
        workspaceRole: 'viewer'
    };
    const res = response();
    let nextCalled = false;

    requireRole('admin')(req, res, () => { nextCalled = true; });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
});

test('workspace middleware rejects a membership without a recognized role', async () => {
    const req = { user: { sub: 'user-alice' } };
    const res = response();
    let nextCalled = false;
    await createWorkspaceMiddleware(async () => ({
        workspaceId: '11111111-1111-4111-8111-111111111111', role: undefined
    }))(req, res, () => { nextCalled = true; });
    assert.equal(res.statusCode, 403);
    assert.equal(nextCalled, false);
});

test('default workspace middleware does not bootstrap conference-only users', async () => {
    const originalContext = workspaceService.resolveAuthContext;
    const originalResolve = workspaceService.resolveWorkspace;
    workspaceService.resolveAuthContext = async (user, authUser) => {
        assert.equal(user.sub, 'conference-user');
        assert.equal(authUser.email, 'member@example.test');
        return { workspaceId: null, role: 'viewer', conferenceOnly: true, accessUnavailable: false };
    };
    workspaceService.resolveWorkspace = async () => {
        throw new Error('conference-only identities must not bootstrap a workspace');
    };
    try {
        const req = {
            user: { sub: 'conference-user' },
            authUser: { email: 'member@example.test' }
        };
        const res = response();
        let nextCalled = false;
        await createWorkspaceMiddleware()(req, res, () => { nextCalled = true; });
        assert.equal(res.statusCode, 403);
        assert.deepEqual(res.body, { error: 'Workspace access required' });
        assert.equal(nextCalled, false);
    } finally {
        workspaceService.resolveAuthContext = originalContext;
        workspaceService.resolveWorkspace = originalResolve;
    }
});

test('default resolver does not bootstrap unknown identities', async () => {
    const originalContext = workspaceService.resolveAuthContext;
    const originalResolve = workspaceService.resolveWorkspace;
    workspaceService.resolveAuthContext = async () => ({
        workspaceId: null, role: 'viewer', conferenceOnly: false, accessUnavailable: true
    });
    workspaceService.resolveWorkspace = async () => {
        throw new Error('default middleware must not bootstrap a workspace');
    };
    try {
        assert.equal(await resolveWorkspaceAccess({ sub: 'new-user' }, {}), null);
    } finally {
        workspaceService.resolveAuthContext = originalContext;
        workspaceService.resolveWorkspace = originalResolve;
    }
});

test('default resolver does not bootstrap an identity with revoked conference access', async () => {
    const originalContext = workspaceService.resolveAuthContext;
    const originalResolve = workspaceService.resolveWorkspace;
    workspaceService.resolveAuthContext = async () => ({
        workspaceId: null, role: 'viewer', conferenceOnly: false, accessUnavailable: true
    });
    workspaceService.resolveWorkspace = async () => {
        throw new Error('revoked invitation must not bootstrap a workspace');
    };
    try {
        assert.equal(await resolveWorkspaceAccess({ sub: 'revoked-user' }, {
            email: 'revoked@example.test', email_confirmed_at: '2026-12-01T00:00:00Z'
        }), null);
    } finally {
        workspaceService.resolveAuthContext = originalContext;
        workspaceService.resolveWorkspace = originalResolve;
    }
});

test('custom workspace resolver remains compatible and receives verified auth user as second argument', async () => {
    const authUser = { id: 'user-alice', email: 'alice@example.test' };
    const middleware = createWorkspaceMiddleware(async (user, verifiedUser) => {
        assert.equal(user.sub, 'user-alice');
        assert.equal(verifiedUser, authUser);
        return { workspaceId: 'workspace-alice', role: 'viewer' };
    });
    const req = { user: { sub: 'user-alice' }, authUser };
    await middleware(req, response(), () => {});
    assert.equal(req.workspaceRole, 'viewer');
});
