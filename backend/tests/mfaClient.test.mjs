import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = name => fs.readFileSync(new URL(`../public/js/${name}`, import.meta.url), 'utf8')
    .replace(/^import .*;$/gm, '')
    .replaceAll('export async function ', 'async function ')
    .replaceAll('export function ', 'function ');
const needsMfaSource = read('auth.js').match(/function needsMfa\(account\) \{[\s\S]*?\n\}/)[0];

function element() {
    return {
        hidden: true, textContent: '', handlers: {},
        elements: { code: { value: '', focus() {} }, proof: { value: '' } },
        addEventListener(name, handler) { this.handlers[name] = handler; },
        querySelector: () => ({ disabled: false }),
        removeAttribute() {}, reset() {}
    };
}

function mfaPage(factors) {
    const server = { started: false };
    const elements = new Map();
    const challenges = [];
    const context = {
        document: { getElementById(id) {
            if (!elements.has(id)) elements.set(id, element());
            return elements.get(id);
        } },
        getSupabase: async () => ({ auth: { mfa: {
            listFactors: async () => ({ data: { totp: factors, all: factors } }),
            challenge: async ({ factorId }) => {
                challenges.push(factorId);
                return { error: new Error('stop after challenge') };
            }
        } } }),
        getSession: async () => ({}), signOut: async () => {},
        getWorkspaceAccount: async () => ({ mfaRequired: true, selfServiceActivationPending: true, mfaSetupAuthorized: true }),
        fetch: async () => ({ ok: server.started, json: async () => ({ error: 'This account already had an authenticator.' }) })
    };
    vm.runInNewContext(`${needsMfaSource}\n${read('mfa.js')}\nglobalThis.initializeMfa = initializeMfa;`, context);
    return { get: id => context.document.getElementById(id), initialize: context.initializeMfa, challenges, server };
}

const enrolledChair = {
    role: 'viewer', conferenceOnly: true, mfaRequired: true, approvedFactorVerified: false, aal: 'aal1',
    trustedSetupApproved: false, selfServiceActivationPending: false, mfaSetupAuthorized: false,
    approvedTotpFactorId: 'pinned'
};

test('a returning self-enrolled chair is asked for the pinned authenticator, not another activation code', async () => {
    const page = mfaPage([{ id: 'other' }, { id: 'pinned' }]);
    await page.initialize(enrolledChair, () => {});
    assert.equal(page.get('mfa-activation').hidden, true);
    assert.equal(page.get('mfa-form').hidden, false);
    page.get('mfa-form').elements.code.value = '123456';
    await page.get('mfa-form').handlers.submit({ preventDefault() {} });
    assert.deepEqual(page.challenges, ['pinned']);
});

test('a missing pinned authenticator leads to recovery and never to a new enrollment', async () => {
    const page = mfaPage([{ id: 'other' }]);
    await page.initialize(enrolledChair, () => {});
    assert.equal(page.get('mfa-form').hidden, true);
    assert.equal(page.get('mfa-enroll').hidden, true);
    assert.match(page.get('mfa-description').textContent, /recovery/);
});

test('a first authenticator starts without a code, and a lost one asks for a code', async () => {
    const page = mfaPage([]);
    page.server.started = true;
    await page.initialize({ ...enrolledChair, approvedTotpFactorId: null }, () => {});
    assert.equal(page.get('mfa-enroll').hidden, false);
    assert.notEqual(page.get('mfa-activation').hidden, false);

    const lost = mfaPage([]);
    await lost.initialize({ ...enrolledChair, approvedTotpFactorId: null }, () => {});
    assert.equal(lost.get('mfa-activation').hidden, false);
    assert.equal(lost.get('mfa-form').hidden, true);
    assert.match(lost.get('mfa-description').textContent, /already had an authenticator/);
});
