import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import operatorModule from '../scripts/trustedAuthOperator.js';
import trustedAuthOperations from '../scripts/trustedAuthOperations.js';

const { createOperatorApp } = operatorModule;
const { changeTrustedAuth } = trustedAuthOperations;
const operatorHost = 'operator.confqual.test';
const operatorToken = 'synthetic-operator-token';
const userId = '11111111-1111-4111-8111-111111111111';
const verifiedFactorId = '22222222-2222-4222-8222-222222222222';
const unverifiedFactorId = '33333333-3333-4333-8333-333333333333';
const noPinnedFactor = { getPinnedFactorId: async () => null };

function user(appMetadata = {}) {
    return {
        id: userId,
        email: 'synthetic.user@example.test',
        app_metadata: { role: 'admin', ...appMetadata },
        user_metadata: { full_name: 'Synthetic User' },
        encrypted_password: 'must-not-leak',
        factors: [{ secret: 'must-not-leak' }]
    };
}

function adminMock({ currentUser = user(), factors = [], deleteError = null } = {}) {
    const calls = { listUsers: [], getUserById: [], listFactors: [], deleteFactor: [], updateUserById: [] };
    let storedUser = currentUser;
    const admin = {
        listUsers: async options => {
            calls.listUsers.push(options);
            return { data: { users: [storedUser] }, error: null };
        },
        getUserById: async id => {
            calls.getUserById.push(id);
            return { data: { user: storedUser }, error: null };
        },
        mfa: {
            listFactors: async ({ userId: id }) => {
                calls.listFactors.push(id);
                return { data: { factors }, error: null };
            },
            deleteFactor: async options => {
                calls.deleteFactor.push(options);
                const index = factors.findIndex(factor => factor.id === options.id);
                if (!deleteError && index !== -1) factors.splice(index, 1);
                return { data: null, error: deleteError };
            }
        },
        updateUserById: async (id, attributes) => {
            calls.updateUserById.push({ id, attributes });
            storedUser = {
                ...storedUser,
                ...attributes,
                app_metadata: { ...storedUser.app_metadata, ...attributes.app_metadata }
            };
            return { data: { user: storedUser }, error: null };
        }
    };
    return { admin, calls };
}

async function withOperator(app, run) {
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        await run(base);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
}

function request(base, path, options = {}) {
    const target = new URL(`${base}${path}`);
    const headers = { ...options.headers, host: options.headers?.host || operatorHost };
    return new Promise((resolve, reject) => {
        const req = http.request(target, { method: options.method, headers }, res => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { body += chunk; });
            res.on('end', () => resolve({
                status: res.statusCode,
                json: async () => JSON.parse(body)
            }));
        });
        req.on('error', reject);
        if (options.body) req.write(options.body);
        req.end();
    });
}

test('operator console requires its exact Host and operator token before exposing users', async () => {
    const { admin, calls } = adminMock();
    const app = createOperatorApp(admin, { token: operatorToken, host: operatorHost, activationService: noPinnedFactor });

    await withOperator(app, async base => {
        assert.equal((await request(base, '/api/users', { headers: { host: `evil.${operatorHost}`, 'x-operator-token': operatorToken } })).status, 400);
        assert.equal((await request(base, '/api/users')).status, 403);
        assert.equal((await request(base, '/api/users', { headers: { 'x-operator-token': 'wrong' } })).status, 403);
        assert.equal((await request(base, '/api/users?page=1', { headers: { 'x-operator-token': operatorToken } })).status, 200);
        assert.equal(calls.listUsers.length, 1);
        assert.equal(calls.listUsers[0].page, 1);
    });
});

test('operator detail redacts user credentials and only returns verified TOTP factors', async () => {
    const factors = [
        { id: verifiedFactorId, factor_type: 'totp', status: 'verified', friendly_name: 'Authenticator' },
        { id: unverifiedFactorId, factor_type: 'totp', status: 'unverified', secret: 'must-not-leak' },
        { id: '44444444-4444-4444-8444-444444444444', factor_type: 'phone', status: 'verified', phone: '+15555550123' }
    ];
    const { admin } = adminMock({ factors });
    const app = createOperatorApp(admin, { token: operatorToken, host: operatorHost, activationService: noPinnedFactor });

    await withOperator(app, async base => {
        const response = await request(base, `/api/users/${userId}`, { headers: { 'x-operator-token': operatorToken } });
        assert.equal(response.status, 200);
        const body = await response.json();
        const json = JSON.stringify(body);
        assert.match(json, new RegExp(verifiedFactorId));
        assert.doesNotMatch(json, new RegExp(unverifiedFactorId));
        assert.doesNotMatch(json, /encrypted_password|must-not-leak|app_metadata|user_metadata|phone/);
    });
});

test('operator setup and approval require verified identity, a same-origin JSON POST, and a verified TOTP factor', async () => {
    const factors = [{ id: unverifiedFactorId, factor_type: 'totp', status: 'verified' }];
    const { admin, calls } = adminMock({ factors });
    const app = createOperatorApp(admin, { token: operatorToken, host: operatorHost, activationService: noPinnedFactor });
    const headers = { 'x-operator-token': operatorToken, origin: `http://${operatorHost}`, 'content-type': 'application/json' };

    await withOperator(app, async base => {
        assert.equal((await request(base, `/api/users/${userId}/setup`, { method: 'POST', headers: { 'x-operator-token': operatorToken } })).status, 403);
        assert.equal((await request(base, `/api/users/${userId}/setup`, { method: 'POST', headers: { 'x-operator-token': operatorToken, origin: `http://${operatorHost}` } })).status, 415);
        assert.equal((await request(base, `/api/users/${userId}/setup`, { method: 'POST', headers, body: JSON.stringify({ identityVerified: false }) })).status, 400);

        const setup = await request(base, `/api/users/${userId}/setup`, { method: 'POST', headers, body: JSON.stringify({ identityVerified: true }) });
        assert.equal(setup.status, 200);
        assert.deepEqual(calls.deleteFactor, [{ userId, id: unverifiedFactorId }]);
        assert.deepEqual(calls.updateUserById[0], {
            id: userId,
            attributes: { app_metadata: { role: 'admin', confqual_access_approved: false, confqual_mfa_setup_authorized: true, confqual_approved_totp_factor_id: null } }
        });

        const outdated = await request(base, `/api/users/${userId}/approve`, { method: 'POST', headers, body: JSON.stringify({ identityVerified: true, factorId: unverifiedFactorId }) });
        assert.equal(outdated.status, 409);
        assert.equal(calls.updateUserById.length, 1);

        factors.push({ id: verifiedFactorId, factor_type: 'totp', status: 'verified' });
        const approve = await request(base, `/api/users/${userId}/approve`, { method: 'POST', headers, body: JSON.stringify({ identityVerified: true, factorId: verifiedFactorId }) });
        assert.equal(approve.status, 200);
        assert.deepEqual(calls.updateUserById[1], {
            id: userId,
            attributes: { app_metadata: { role: 'admin', confqual_access_approved: true, confqual_mfa_setup_authorized: false, confqual_approved_totp_factor_id: verifiedFactorId } }
        });
    });
});

test('a failed setup factor deletion leaves access unauthorized', async () => {
    const { admin, calls } = adminMock({
        factors: [{ id: verifiedFactorId, factor_type: 'totp', status: 'verified' }],
        deleteError: new Error('synthetic deletion failure')
    });
    const app = createOperatorApp(admin, { token: operatorToken, host: operatorHost, activationService: noPinnedFactor });

    await withOperator(app, async base => {
        const response = await request(base, `/api/users/${userId}/setup`, {
            method: 'POST',
            headers: { 'x-operator-token': operatorToken, origin: `http://${operatorHost}`, 'content-type': 'application/json' },
            body: JSON.stringify({ identityVerified: true })
        });
        assert.equal(response.status, 502);
        assert.equal(calls.updateUserById.length, 0);
    });
});

test('operator recovery revokes the database factor binding and legacy approval before returning', async () => {
    const factors = [{ id: verifiedFactorId, factor_type: 'totp', status: 'verified' }];
    const { admin, calls } = adminMock({
        currentUser: user({ confqual_access_approved: true, confqual_approved_totp_factor_id: verifiedFactorId }),
        factors
    });
    const revocations = [];
    const message = await changeTrustedAuth(admin, {
        action: 'recover', userId, confirmIdentity: async () => {},
        activationService: { revokeUserFactor: async (...args) => revocations.push(args) }
    });

    assert.match(message, /all remaining authenticator factors were removed/i);
    assert.deepEqual(revocations, [[userId, 'operator_factor_recovery', { email: 'synthetic.user@example.test' }]]);
    assert.deepEqual(calls.updateUserById[0].attributes.app_metadata, {
        role: 'admin', confqual_access_approved: false,
        confqual_approved_totp_factor_id: null,
        confqual_mfa_setup_authorized: false
    });
    assert.deepEqual(calls.deleteFactor, [{ userId, id: verifiedFactorId }]);
});

test('setup cannot bypass recovery for an account with a database-pinned factor', async () => {
    const { admin, calls } = adminMock();
    await assert.rejects(changeTrustedAuth(admin, {
        action: 'setup', userId, confirmIdentity: async () => {},
        activationService: { getPinnedFactorId: async () => verifiedFactorId }
    }), /already bound to this account/i);

    assert.equal(calls.updateUserById.length, 0);
    assert.deepEqual(calls.deleteFactor, []);
});

test('operator recovery still removes Auth factors when database pin revocation fails, then reports incomplete recovery', async () => {
    const { admin, calls } = adminMock({ factors: [{ id: verifiedFactorId, factor_type: 'totp', status: 'verified' }] });
    await assert.rejects(changeTrustedAuth(admin, {
        action: 'recover', userId, confirmIdentity: async () => {},
        activationService: { revokeUserFactor: async () => { throw new Error('database unavailable'); } }
    }), error => error instanceof AggregateError && /retry recovery/i.test(error.message));

    assert.equal(calls.updateUserById.length, 1);
    assert.deepEqual(calls.deleteFactor, [{ userId, id: verifiedFactorId }]);
});
