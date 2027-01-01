import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const dbPath = require.resolve('../config/database.js');
const db = { query: async () => ({ rows: [], rowCount: 0 }) };
require.cache[dbPath] = { exports: db };
const workspaceService = require('../services/workspaceService.js');

async function withQueries(responses, run) {
    const original = db.query;
    const statements = [];
    db.query = async (sql, params) => {
        statements.push({ sql, params });
        if (typeof responses === 'function') return responses(sql, params);
        return responses.shift() ?? { rows: [], rowCount: 0 };
    };
    try {
        const result = await run(statements);
        assert.ok(statements.every(({ sql }) => /^\s*SELECT\b/i.test(sql)), 'auth context must use read-only SELECT statements');
        return result;
    } finally {
        db.query = original;
    }
}

test('auth context preserves an existing workspace membership without writes', async () => {
    await withQueries([{ rows: [{ workspace_id: 'workspace-1', role: 'admin' }] }], async statements => {
        assert.deepEqual(await workspaceService.resolveAuthContext({ sub: 'user-1' }, {}), {
            workspaceId: 'workspace-1', role: 'admin', conferenceOnly: false, accessUnavailable: false, mfaRequired: true
        });
        assert.equal(statements.length, 1);
    });
});

test('conference membership produces viewer-only conference context', async () => {
    await withQueries((sql) => {
        if (/FROM workspace_member wm/.test(sql)) return { rows: [] };
        if (/FROM conference_member cm/.test(sql)) return { rows: [{ role: 'viewer' }], rowCount: 1 };
        if (/SELECT 1 FROM \(/.test(sql)) return { rows: [{ '?column?': 1 }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
    }, async () => {
        assert.deepEqual(await workspaceService.resolveAuthContext({ sub: 'user-2' }, {
            email: 'member@example.test', email_confirmed_at: '2026-12-01T00:00:00Z'
        }), { workspaceId: null, role: 'viewer', conferenceOnly: true, accessUnavailable: false, mfaRequired: true });
    });
});

test('verified chair invitation is only a viewer context and binds lookup to confirmed email', async () => {
    await withQueries((sql, params) => {
        if (/SELECT 1 FROM \(/.test(sql)) return { rows: [{ '?column?': 1 }], rowCount: 1 };
        if (/FROM workspace_member wm|FROM conference_member cm/.test(sql)) return { rows: [], rowCount: 0 };
        if (/FROM conference_invitation i/.test(sql)) {
            assert.deepEqual(params, ['chair@example.test']);
            return { rows: [{ id: 'invitation' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
    }, async statements => {
        const context = await workspaceService.resolveAuthContext({ sub: 'user-3' }, {
            email: ' Chair@Example.Test ', email_confirmed_at: '2026-12-01T00:00:00Z'
        });
        assert.deepEqual(context, { workspaceId: null, role: 'viewer', conferenceOnly: true, accessUnavailable: false, mfaRequired: true });
        assert.ok(statements.some(({ sql }) => /FROM conference_invitation i/.test(sql)));
    });
});

test('unverified identity and unmatched verified email do not receive conference context', async () => {
    await withQueries(() => ({ rows: [], rowCount: 0 }), async statements => {
        assert.deepEqual(await workspaceService.resolveAuthContext({ sub: 'user-4' }, {
            email: 'invited@example.test', email_confirmed_at: null
        }), { workspaceId: null, role: 'viewer', conferenceOnly: false, accessUnavailable: true, mfaRequired: false });
        assert.equal(statements.length, 10);
        assert.equal(statements.some(({ sql, params }) => /FROM conference_invitation\b/.test(sql) &&
            params.includes('invited@example.test')), false,
        'unverified email must not be used to look up legacy invitations');
    });

    await withQueries(() => ({ rows: [], rowCount: 0 }), async statements => {
        assert.deepEqual(await workspaceService.resolveAuthContext({ sub: 'user-5' }, {
            email: 'wrong@example.test', email_confirmed_at: '2026-12-01T00:00:00Z'
        }), { workspaceId: null, role: 'viewer', conferenceOnly: false, accessUnavailable: true, mfaRequired: false });
        assert.equal(statements.length, 12);
        assert.ok(statements.some(({ sql, params }) => /trusted_activation_proof/.test(sql) &&
            params.includes('wrong@example.test')),
        'support context must bind the proof lookup to the verified account email');
    });
});

test('accepted native reviewer context requires an active reviewer appointment', async () => {
    await withQueries(sql => {
        if (/FROM native_reviewer_invitation/.test(sql)) return { rows: [{ id: 'appointment' }], rowCount: 1 };
        if (/FROM \(\s*SELECT 1 FROM conference_member/.test(sql)) return { rows: [{ '?column?': 1 }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
    }, async statements => {
        const context = await workspaceService.resolveAuthContext({ sub: 'reviewer-1' }, {});
        assert.deepEqual(context, { workspaceId: null, role: 'viewer', conferenceOnly: true, accessUnavailable: false, mfaRequired: true });
        const reviewerQuery = statements.find(({ sql }) => /FROM native_reviewer_invitation/.test(sql));
        assert.match(reviewerQuery.sql, /native_reviewer_appointment/);
        assert.match(reviewerQuery.sql, /revoked_at IS NULL/);
    });
});

test('workspace viewers receive an MFA hint while any current chair or reviewer grant is active', async () => {
    for (const { grants, privileged } of [
        { grants: ['native-chair', 'revoked-reviewer'], privileged: true },
        { grants: ['revoked-chair', 'native-reviewer'], privileged: true },
        { grants: ['revoked-chair', 'revoked-reviewer'], privileged: false },
        { grants: ['legacy-chair'], privileged: true },
        { grants: [], privileged: false }
    ]) {
        await withQueries(sql => {
            if (/FROM workspace_member wm/.test(sql)) {
                return { rows: [{ workspace_id: 'workspace-1', role: 'viewer' }], rowCount: 1 };
            }
            if (/SELECT 1 FROM \(/.test(sql)) return { rows: privileged ? [{ '?column?': 1 }] : [], rowCount: privileged ? 1 : 0 };
            return { rows: [], rowCount: 0 };
        }, async statements => {
            const context = await workspaceService.resolveAuthContext({ sub: 'viewer-1' }, {
                email: 'viewer@example.test', email_confirmed_at: '2026-12-01T00:00:00Z'
            });
            assert.equal(context.mfaRequired, privileged, `${grants.join(', ') || 'no grant'} state`);
            assert.equal(context.role, 'viewer');
            const privilegeQuery = statements.find(({ sql }) => /SELECT 1 FROM \(/.test(sql));
            assert.match(privilegeQuery.sql, /native_chair_invitation/);
            assert.match(privilegeQuery.sql, /native_reviewer_invitation/);
            assert.match(privilegeQuery.sql, /revoked_at IS NULL/);
        });
    }
});

test('a workspace without a conference of its own starts with the upload only', async () => {
    const admin = { workspaceId: 'workspace-1', role: 'admin' };
    const ask = (responses, context = admin) => withQueries(responses, () => workspaceService.isAnalyticsOnly(context, { sub: 'user-1' }, {}));
    assert.equal(await ask([]), true);
    assert.equal(await ask([{ rows: [{}], rowCount: 1 }]), false); // a conference is being set up
    assert.equal(await ask([{ rows: [], rowCount: 0 }, { rows: [{}], rowCount: 1 }]), false); // a role elsewhere
    assert.equal(await ask([], { ...admin, role: 'viewer' }), false);
    assert.equal(await ask([], { workspaceId: null, role: 'viewer' }), false);
});
