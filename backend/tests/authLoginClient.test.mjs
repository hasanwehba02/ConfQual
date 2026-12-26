import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = (await readFile(new URL('../public/js/login.js', import.meta.url), 'utf8'))
    .replace("import { getSupabase, getWorkspaceAccount } from './auth.js';", '')
    .replaceAll('export async function ', 'async function ')
    .replaceAll('export function ', 'function ');
const context = vm.createContext({ URL, URLSearchParams });
vm.runInContext(`${source}\nglobalThis.consumeAuthCallback = consumeAuthCallback;`, context);

const session = { access_token: 'access', refresh_token: 'refresh' };

test('email confirmation callback exchanges a PKCE code then removes it from the address', async () => {
    const calls = [];
    const supabase = { auth: { exchangeCodeForSession: async code => {
        calls.push(code);
        return { data: { session }, error: null };
    } } };
    let cleared = false;
    const result = await context.consumeAuthCallback(supabase, 'https://app.example/login.html?code=one-time-code', () => { cleared = true; });
    assert.deepEqual(calls, ['one-time-code']);
    assert.equal(result.access_token, 'access');
    assert.equal(cleared, true);
});

test('email confirmation callback restores an implicit-flow session from the fragment', async () => {
    let received;
    const supabase = { auth: { setSession: async input => {
        received = input;
        return { data: { session }, error: null };
    } } };
    let cleared = false;
    const result = await context.consumeAuthCallback(supabase,
        'https://app.example/login.html#access_token=access&refresh_token=refresh&type=signup', () => { cleared = true; });
    assert.equal(received.access_token, 'access');
    assert.equal(received.refresh_token, 'refresh');
    assert.equal(result.refresh_token, 'refresh');
    assert.equal(cleared, true);
});

test('email confirmation callback verifies a token hash when the provider template uses one', async () => {
    let received;
    const supabase = { auth: { verifyOtp: async input => {
        received = input;
        return { data: { session }, error: null };
    } } };
    const result = await context.consumeAuthCallback(supabase,
        'https://app.example/login.html?token_hash=single-use&type=signup', () => {});
    assert.equal(received.token_hash, 'single-use');
    assert.equal(received.type, 'signup');
    assert.equal(result.access_token, 'access');
});

test('ordinary sign-in URLs are left alone', async () => {
    let cleared = false;
    const result = await context.consumeAuthCallback({ auth: {} }, 'https://app.example/login.html', () => { cleared = true; });
    assert.equal(result, null);
    assert.equal(cleared, false);
});

test('provider callback errors clear secret URL parameters before showing an error', async () => {
    let cleared = false;
    await assert.rejects(context.consumeAuthCallback({ auth: {} },
        'https://app.example/login.html#error=access_denied&error_description=expired+link', () => { cleared = true; }), /expired link/);
    assert.equal(cleared, true);
});

test('thrown provider errors still clear one-time codes from the address', async () => {
    let cleared = false;
    const supabase = { auth: { exchangeCodeForSession: async () => { throw new Error('network failed'); } } };
    await assert.rejects(context.consumeAuthCallback(supabase,
        'https://app.example/login.html?code=single-use', () => { cleared = true; }), /network failed/);
    assert.equal(cleared, true);
});
