import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const dbPath = require.resolve('../config/database.js');
const pinnedFactorId = 'pinned-factor';
const sessionFactorId = 'session-factor';
const userId = '11111111-1111-4111-8111-111111111111';
const sessionId = '22222222-2222-4222-8222-222222222222';
let factorId = pinnedFactorId;
let databaseFactorId = null;
let pendingActivation = [];
let factorLookupCount = 0;
const db = {
    query: async sql => {
        if (sql.includes('FROM public.trusted_user_factor')) {
            return { rows: databaseFactorId ? [{ factor_id: databaseFactorId }] : [] };
        }
        if (sql.includes('FROM public.trusted_activation_proof')) return { rows: pendingActivation };
        return { rows: [{ workspace_id: 'workspace-1', role: 'admin' }] };
    },
    withTransaction: async callback => callback(db),
    getSessionFactorId: async (receivedSessionId, receivedUserId) => {
        factorLookupCount += 1;
        assert.equal(receivedSessionId, sessionId);
        assert.equal(receivedUserId, userId);
        return factorId;
    }
};
require.cache[dbPath] = { exports: db };
const { getAuthContext } = require('../routes/authRoutes.js');

async function authContext({ aal = 'aal2', amr = [{ method: 'totp' }] } = {}) {
    let body;
    let forwardedError;
    await getAuthContext({
        user: { sub: userId, session_id: sessionId, aal, amr },
        authUser: {
            email: 'user@example.test',
            app_metadata: {
                confqual_access_approved: true,
                confqual_approved_totp_factor_id: pinnedFactorId
            }
        }
    }, { json: value => { body = value; } }, error => { forwardedError = error; });
    if (forwardedError) throw forwardedError;
    return body;
}

test('auth context only approves the pinned TOTP factor for this session and identity', async () => {
    factorId = pinnedFactorId;
    assert.equal((await authContext()).approvedFactorVerified, true);

    factorId = sessionFactorId;
    assert.equal((await authContext()).approvedFactorVerified, false);
});

test('auth context does not query or approve a factor without AAL2 TOTP evidence', async () => {
    factorId = pinnedFactorId;
    factorLookupCount = 0;
    assert.equal((await authContext({ aal: 'aal1' })).approvedFactorVerified, false);
    assert.equal((await authContext({ amr: [{ method: 'phone' }] })).approvedFactorVerified, false);
    assert.equal(factorLookupCount, 0);
});

test('unapproved context uses an activation DB factor and rejects an absent or revoked pin', async () => {
    factorId = pinnedFactorId;
    databaseFactorId = pinnedFactorId;
    const user = {
        sub: userId,
        session_id: sessionId,
        aal: 'aal2',
        amr: [{ method: 'totp' }]
    };
    let body;
    const response = { json: value => { body = value; } };
    let forwardedError;
    await getAuthContext({
        user,
        authUser: { email: 'user@example.test', email_confirmed_at: '2026-01-01', app_metadata: { confqual_access_approved: false } }
    }, response, error => { forwardedError = error; });
    if (forwardedError) throw forwardedError;
    assert.equal(body.approvedFactorVerified, true);
    assert.equal(body.trustedSetupApproved, false);

    factorId = sessionFactorId;
    await getAuthContext({
        user,
        authUser: { email: 'user@example.test', email_confirmed_at: '2026-01-01', app_metadata: { confqual_access_approved: false } }
    }, response, error => { forwardedError = error; });
    if (forwardedError) throw forwardedError;
    assert.equal(body.approvedFactorVerified, false);

    databaseFactorId = null;
    pendingActivation = [];
    await getAuthContext({
        user,
        authUser: { email: 'user@example.test', email_confirmed_at: '2026-01-01', app_metadata: { confqual_access_approved: false } }
    }, response, error => { forwardedError = error; });
    if (forwardedError) throw forwardedError;
    assert.equal(body.approvedFactorVerified, false);
    assert.equal(body.mfaSetupAuthorized, false);
});

test('a workspace viewer with a live support grant must verify MFA and is offered support access', async () => {
    const originalQuery = db.query;
    let granted = true;
    db.query = async sql => {
        if (sql.includes('FROM support_grant')) return { rows: granted ? [{ id: 'grant' }] : [] };
        if (sql.includes('FROM workspace_member wm')) return { rows: [{ workspace_id: 'workspace-1', role: 'viewer' }] };
        return { rows: [], rowCount: 0 };
    };
    try {
        const read = async () => {
            let body;
            await getAuthContext({
                user: { sub: userId, session_id: sessionId, aal: 'aal1', amr: [] },
                authUser: { email: 'user@example.test', email_confirmed_at: '2026-01-01', app_metadata: {} }
            }, { json: value => { body = value; } }, error => { throw error; });
            return { supportAccess: body.supportAccess, supportOnly: body.supportOnly, mfaRequired: body.mfaRequired };
        };
        assert.deepEqual(await read(), { supportAccess: true, supportOnly: false, mfaRequired: true });
        granted = false;
        assert.deepEqual(await read(), { supportAccess: false, supportOnly: false, mfaRequired: false });
    } finally {
        db.query = originalQuery;
    }
});

test('pending activation claim enables enrollment without a metadata approval flag', async () => {
    databaseFactorId = null;
    pendingActivation = [{ id: 'pending-proof' }];
    let body;
    let forwardedError;
    await getAuthContext({
        user: { sub: userId, session_id: sessionId, aal: 'aal1', amr: [] },
        authUser: { email: 'user@example.test', email_confirmed_at: '2026-01-01', app_metadata: { confqual_access_approved: false } }
    }, { json: value => { body = value; } }, error => { forwardedError = error; });
    if (forwardedError) throw forwardedError;
    assert.equal(body.mfaSetupAuthorized, true);
    assert.equal(body.selfServiceActivationPending, true);
    assert.equal(body.approvedFactorVerified, false);
});
