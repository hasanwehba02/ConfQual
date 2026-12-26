import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../public/js');
const authSource = fs.readFileSync(path.join(publicDir, 'auth.js'), 'utf8')
    .replaceAll('export async function ', 'async function ')
    .replaceAll('export function ', 'function ');

test('support token stays in memory and is attached only to analytics/settings requests', async () => {
    const requests = [];
    const writes = [];
    const session = { access_token: 'synthetic-session-token' };
    const supabase = { auth: {
        getSession: async () => ({ data: { session }, error: null }),
        signOut: async () => ({ error: null })
    } };
    const location = { pathname: '/login.html', replace: url => writes.push(url) };
    const window = {
        Headers,
        Request,
        fetch: async (url, init = {}) => {
            requests.push({ url, init });
            if (url === '/api/auth/config') {
                return { ok: true, json: async () => ({ url: 'https://synthetic.supabase.co', publishableKey: 'key' }) };
            }
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
        },
        location,
        localStorage: {
            removeItem() {},
            setItem: () => { throw new Error('support token must not be stored'); }
        },
        addEventListener() {},
        supabase: { createClient: () => supabase }
    };
    const context = vm.createContext({ window, URL, Headers });
    vm.runInContext(`${authSource}\nglobalThis.api = { installAuthenticatedFetch, setSupportToken, clearSupportToken, signOut };`, context);
    const { api } = context;
    const token = 'A'.repeat(43);
    api.installAuthenticatedFetch();
    api.setSupportToken(token);

    await window.fetch('/api/settings');
    await window.fetch('/api/settings/history');
    await window.fetch('/api/analytics/conferences');
    await window.fetch('/api/support/grants');
    await window.fetch('/api/auth/context');
    await window.fetch('/api/analyticsOther');
    await window.fetch('/api/analytics/log', { method: 'POST' });
    const sent = requests.filter(request => request.url !== '/api/auth/config');
    assert.equal(sent[0].init.headers.get('x-support-token'), token);
    assert.equal(sent[1].init.headers.get('x-support-token'), token);
    assert.equal(sent[2].init.headers.get('x-support-token'), token);
    assert.equal(sent[3].init.headers.has('x-support-token'), false);
    assert.equal(sent[4].init.headers.has('x-support-token'), false);
    assert.equal(sent[5].init.headers.has('x-support-token'), false);
    assert.equal(sent[6].init.headers.has('x-support-token'), false);

    api.clearSupportToken();
    await window.fetch('/api/analytics/conferences');
    assert.equal(requests.at(-1).init.headers.has('x-support-token'), false);

    api.setSupportToken(token);
    await api.signOut();
    await window.fetch('/api/settings');
    assert.equal(requests.at(-1).init.headers.has('x-support-token'), false);
    assert.deepEqual(writes, ['/login.html']);
});

test('invalid support tokens are rejected before entering memory', () => {
    const window = { fetch: async () => {}, addEventListener() {} };
    const context = vm.createContext({ window, URL, Headers });
    vm.runInContext(`${authSource}\nglobalThis.setSupportToken = setSupportToken;`, context);
    assert.throws(() => context.setSupportToken('too-short'), /valid support grant token/);
});
