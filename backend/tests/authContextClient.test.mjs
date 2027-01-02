import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../public/js');
const authSource = fs.readFileSync(path.join(publicDir, 'auth.js'), 'utf8')
    .replaceAll('export async function ', 'async function ')
    .replaceAll('export function ', 'function ');

function authClient(respond) {
    const requests = [];
    const window = { fetch: async (url, init) => {
        requests.push(url);
        return respond(url, init);
    }, addEventListener() {} };
    const context = { window };
    vm.runInNewContext(`${authSource}\nglobalThis.api = { getWorkspaceAccount, needsMfa };`, context);
    return { api: context.api, requests };
}

const response = (body, ok = true) => ({ ok, json: async () => body });
const session = { access_token: 'synthetic-token' };

test('conference-only context skips legacy workspace lookup', async () => {
    const { api, requests } = authClient(async () => response({
        conferenceOnly: true, accessUnavailable: false, role: 'viewer'
    }));
    const account = await api.getWorkspaceAccount(session);
    assert.equal(account.conferenceOnly, true);
    assert.deepEqual(requests, ['/api/auth/context']);
});

test('unapproved unavailable context opens the empty page without workspace bootstrap lookup', async () => {
    const { api, requests } = authClient(async () => response({
        accessUnavailable: true, trustedSetupApproved: false, mfaSetupAuthorized: false
    }));
    assert.equal((await api.getWorkspaceAccount(session)).accessUnavailable, true);
    assert.deepEqual(requests, ['/api/auth/context']);
});

test('operator-approved unavailable context cannot create workspace access through a legacy lookup', async () => {
    const { api, requests } = authClient(async () => response({ accessUnavailable: true, trustedSetupApproved: true }));
    assert.equal((await api.getWorkspaceAccount(session)).accessUnavailable, true);
    assert.deepEqual(requests, ['/api/auth/context']);
});

test('failed context response rejects without legacy fallback', async () => {
    const { api, requests } = authClient(async () => response({ error: 'Context unavailable' }, false));
    await assert.rejects(api.getWorkspaceAccount(session), /Context unavailable/);
    assert.deepEqual(requests, ['/api/auth/context']);
});

test('MFA policy prompts at AAL1 and accepts verified AAL2 TOTP', () => {
    const { api } = authClient(async () => response({}));
    assert.equal(api.needsMfa({ mfaRequired: true, aal: 'aal1', totpVerified: false }), true);
    assert.equal(api.needsMfa({ mfaRequired: true, trustedSetupApproved: true, approvedFactorVerified: true, aal: 'aal2', totpVerified: true }), false);
    assert.equal(api.needsMfa({ mfaRequired: true, aal: 'aal2', totpVerified: false }), true);
});

test('wrong-factor AAL2 prompts for the pinned factor while pending setup can finish verification', () => {
    const { api } = authClient(async () => response({}));
    assert.equal(api.needsMfa({ mfaRequired: true, trustedSetupApproved: true, approvedFactorVerified: false, aal: 'aal2', totpVerified: true }), true);
    assert.equal(api.needsMfa({ mfaRequired: true, trustedSetupApproved: true, aal: 'aal2', totpVerified: true }), true);
    assert.equal(api.needsMfa({ mfaSetupAuthorized: true, trustedSetupApproved: false, aal: 'aal2', totpVerified: true }), false);
    assert.equal(api.needsMfa({ mfaRequired: true, selfServiceActivationPending: true, aal: 'aal2', totpVerified: true }), true);
    assert.equal(api.needsMfa({ mfaRequired: true, selfServiceActivationPending: false, approvedFactorVerified: true, aal: 'aal2', totpVerified: true }), false);
});

test('users without privileged MFA requirements can enter the workspace', () => {
    const { api } = authClient(async () => response({}));
    assert.equal(api.needsMfa({ role: 'viewer', mfaRequired: false, aal: 'aal1', totpVerified: false }), false);
});

test('conference-only workspace returns before analytics and settings initialization', () => {
    const main = fs.readFileSync(path.join(publicDir, 'main.js'), 'utf8');
    const branch = main.slice(main.indexOf('if (account.conferenceOnly || account.accessUnavailable)'));
    assert.ok(branch.indexOf('return;') < branch.indexOf('wireUploadView();'));
    assert.ok(branch.indexOf('return;') < branch.indexOf('wireSettingsView();'));
    assert.ok(branch.indexOf('return;') < branch.indexOf('checkExistingData();'));
    assert.ok(branch.includes('wireMembersView({ conferenceOnly: true })'));
    assert.ok(branch.includes('wireUploadView({ sharedOnly: true })'));
});
