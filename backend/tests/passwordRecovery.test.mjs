import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { recoveryRedirect, recoveryTokens, recoveryFactor } from '../public/js/recovery.mjs';

test('recovery redirect uses only the current origin and fixed reset path', () => {
    assert.equal(recoveryRedirect('https://confqual.example'), 'https://confqual.example/reset-password.html');
    assert.equal(recoveryRedirect('http://127.0.0.1:3000'), 'http://127.0.0.1:3000/reset-password.html');
});

test('reset form accepts only complete recovery fragments', () => {
    assert.deepEqual(recoveryTokens('#access_token=a&refresh_token=b&type=recovery'), {
        access_token: 'a', refresh_token: 'b'
    });
    for (const hash of [
        '', '#error=access_denied&type=recovery', '#access_token=a&refresh_token=b&type=invite',
        '#access_token=a&type=recovery', '#refresh_token=b&type=recovery',
        '#access_token=a&refresh_token=b&type=recovery&error=expired'
    ]) {
        assert.equal(recoveryTokens(hash), null, hash);
    }
});

test('password recovery challenges verified TOTP and blocks unsupported MFA', () => {
    assert.deepEqual(recoveryFactor([]), { state: 'password' });
    assert.deepEqual(recoveryFactor([{ id: 'pending', status: 'unverified', factor_type: 'totp' }]), { state: 'password' });
    assert.deepEqual(recoveryFactor([{ id: 'factor', status: 'verified', factor_type: 'totp' }]), {
        state: 'totp', factorId: 'factor'
    });
    assert.deepEqual(recoveryFactor([{ id: 'phone', status: 'verified', factor_type: 'phone' }]), {
        state: 'unsupported'
    });
    assert.deepEqual(recoveryFactor([{ status: 'verified', factor_type: 'totp' }]), {
        state: 'unsupported'
    });
});

const strip = name => fs.readFileSync(new URL(`../public/js/${name}`, import.meta.url), 'utf8')
    .replace(/^import .*;$/gm, '').replace(/^export (async )?function /gm, '$1function ');

async function recoveryPage(script, { hash = '', auth = {} } = {}) {
    const elements = new Map();
    const get = id => {
        if (!elements.has(id)) {
            const field = () => ({ value: '', focus() {} });
            elements.set(id, {
                hidden: true, textContent: '', handlers: {}, reset() {},
                elements: { email: field(), code: field(), password: field(), confirm: field() },
                addEventListener(name, handler) { this.handlers[name] = handler; },
                querySelector: () => ({ disabled: false })
            });
        }
        return elements.get(id);
    };
    const clientOptions = [];
    const saved = new Map([['confqual-session', 'earlier session in this tab']]);
    const window = {
        location: { hash, pathname: '/reset-password.html', origin: 'https://app.example' },
        history: { replaceState() {} }, addEventListener() {}, localStorage: { removeItem() {} },
        sessionStorage: { getItem: key => saved.get(key) ?? null, removeItem: key => saved.delete(key) },
        fetch: async () => ({ ok: true, json: async () => ({ url: 'https://synthetic.supabase.co', publishableKey: 'key' }) }),
        supabase: { createClient: (_url, _key, options) => { clientOptions.push(options.auth); return { auth }; } }
    };
    vm.runInNewContext(`${strip('auth.js')}\n${strip(script)}`, {
        window, URL, document: { getElementById: get }, recoveryRedirect, recoveryTokens, recoveryFactor
    });
    const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise(setImmediate); };
    await settle();
    return { get, clientOptions, saved, submit: async id => { await get(id).handlers.submit({ preventDefault() {} }); await settle(); } };
}

const link = '#access_token=a&refresh_token=b&type=recovery';
const signedIn = { setSession: async () => ({ data: { session: {} }, error: null }) };
const failed = (message, status, code) => ({ data: {}, error: Object.assign(new Error(message), { status, code }) });

test('the reset page keeps its session in memory and removes the one this tab had', async () => {
    const page = await recoveryPage('resetPassword.js', { hash: link, auth: { ...signedIn, mfa: { listFactors: async () => ({ data: { all: [] } }) } } });
    assert.equal(page.clientOptions[0].persistSession, false);
    assert.equal(page.saved.size, 0);
    assert.equal(page.get('recovery-form').hidden, false);
});

test('a bad reset link leaves an existing session alone, and an outage is not reported as a bad link', async () => {
    const bad = await recoveryPage('resetPassword.js', { hash: '#error=access_denied&error_code=otp_expired' });
    assert.match(bad.get('recovery-description').textContent, /invalid or has expired/);
    assert.equal(bad.saved.size, 1);
    const outage = await recoveryPage('resetPassword.js', { hash: link, auth: { setSession: async () => failed('', 503) } });
    assert.match(outage.get('recovery-description').textContent, /could not be reached/);
});

test('a refused new password explains why', async () => {
    const page = await recoveryPage('resetPassword.js', { hash: link, auth: { ...signedIn,
        mfa: { listFactors: async () => ({ data: { all: [] } }) },
        updateUser: async () => failed('New password should be different from the old password.', 422, 'same_password') } });
    await page.submit('recovery-form');
    assert.match(page.get('recovery-message').textContent, /different from the old/);
});

test('a rate-limited reset request says to wait', async () => {
    const page = await recoveryPage('forgotPassword.js', { auth: { resetPasswordForEmail: async () => failed('email rate limit exceeded', 429) } });
    await page.submit('recovery-request-form');
    assert.match(page.get('recovery-request-message').textContent, /Too many attempts/);
});
