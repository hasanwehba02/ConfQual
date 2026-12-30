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
        getSession: async () => ({}), getWorkspaceAccount: async () => ({}), signOut: async () => {}
    };
    vm.runInNewContext(`${needsMfaSource}\n${read('mfa.js')}\nglobalThis.initializeMfa = initializeMfa;`, context);
    return { get: id => context.document.getElementById(id), initialize: context.initializeMfa, challenges };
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

test('an account without a bound authenticator needs an activation code', async () => {
    const page = mfaPage([]);
    await page.initialize({ ...enrolledChair, approvedTotpFactorId: null }, () => {});
    assert.equal(page.get('mfa-activation').hidden, false);
    assert.equal(page.get('mfa-form').hidden, true);
});

test('only accounts without a privileged workspace role can continue with viewer access', async () => {
    for (const [changes, offered] of [
        [{}, true],
        [{ role: 'admin', conferenceOnly: false }, false],
        [{ role: 'chair', conferenceOnly: false }, false],
        [{ supportOnly: true }, false]
    ]) {
        const page = mfaPage([]);
        let skipped = 0;
        await page.initialize({ ...enrolledChair, ...changes }, () => {}, () => { skipped += 1; });
        assert.equal(page.get('mfa-skip').hidden, !offered, JSON.stringify(changes));
        if (offered) {
            page.get('mfa-skip').handlers.click();
            assert.equal(skipped, 1);
        }
    }
});
