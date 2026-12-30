import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const KEY = 'confqual-session';
const source = (await readFile(new URL('../public/js/auth.js', import.meta.url), 'utf8'))
    .replaceAll('export async function ', 'async function ')
    .replaceAll('export function ', 'function ');

function store(entries = []) {
    const map = new Map(entries);
    return { map, getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value), removeItem: key => map.delete(key) };
}

function browser({ saved, blocked = false, auth = {}, respond = async () => ({ ok: true, status: 200, json: async () => ({}) }), pathname = '/' } = {}) {
    const localStorage = store([['sb-synthetic-auth-token', 'legacy-token'], ['confqual.activeConferenceId', '10']]);
    const sessionStorage = store(saved ? [[KEY, saved]] : []);
    const events = new Map();
    const seen = { options: null, requests: [], visited: [], reloads: 0, signOuts: [] };
    const client = { auth: {
        getSession: async () => ({ data: { session: sessionStorage.getItem(KEY) ? { access_token: 'access' } : null }, error: null }),
        signOut: async options => { seen.signOuts.push(options?.scope); return { error: null }; },
        ...auth
    } };
    const window = {
        Headers, Request, localStorage,
        location: { pathname, reload: () => seen.reloads++, replace: url => seen.visited.push(url) },
        addEventListener: (name, handler) => events.set(name, handler),
        fetch: async (url, init) => {
            if (url === '/api/auth/config') {
                return { ok: true, json: async () => ({ url: 'https://synthetic.supabase.co', publishableKey: 'test-key' }) };
            }
            seen.requests.push({ url, init });
            return respond(url, init);
        },
        supabase: { createClient(url, key, options) { seen.options = options.auth; return client; } }
    };
    Object.defineProperty(window, 'sessionStorage', { get() {
        if (blocked) throw new Error('SecurityError');
        return sessionStorage;
    } });
    const context = vm.createContext({ window, URL, Headers });
    vm.runInContext(`${source}\nglobalThis.api = { getSupabase, getSession, getWorkspaceAccount, installAuthenticatedFetch, setSupportToken, signOut, isTransient };`, context);
    return { api: context.api, window, client, events, localStorage, sessionStorage, seen };
}

test('browser auth keeps the session in this tab only and clears legacy saved sessions', async () => {
    const page = browser();
    assert.equal(await page.api.getSupabase(), page.client);
    assert.equal(page.seen.options.persistSession, true);
    assert.equal(page.seen.options.storage, page.sessionStorage);
    assert.equal(page.seen.options.storageKey, KEY);
    assert.equal(page.seen.options.detectSessionInUrl, false);
    assert.deepEqual([...page.localStorage.map], [['confqual.activeConferenceId', '10']]);
});

test('a page restored from the back/forward cache is loaded again', () => {
    const page = browser();
    page.events.get('pageshow')({ persisted: false });
    assert.equal(page.seen.reloads, 0);
    page.events.get('pageshow')({ persisted: true });
    assert.equal(page.seen.reloads, 1);
});

test('blocked browser storage falls back to memory, never to localStorage', async () => {
    const page = browser({ blocked: true });
    await page.api.getSupabase();
    assert.equal(page.seen.options.persistSession, false);
});

test('the password reset page stores nothing and drops the session this tab already had', async () => {
    const page = browser({ saved: 'session' });
    await page.api.getSupabase({ persist: false });
    assert.equal(page.seen.options.persistSession, false);
    assert.equal(page.sessionStorage.map.size, 0);
});

test('a failed start can be retried without reloading', async () => {
    const page = browser();
    const { createClient } = page.window.supabase;
    page.window.supabase.createClient = () => { throw new Error('offline'); };
    await assert.rejects(page.api.getSupabase(), /offline/);
    page.window.supabase.createClient = createClient;
    assert.equal(await page.api.getSupabase(), page.client);
});

test('signing out clears the stored session and support token even when the provider is unreachable', async () => {
    const page = browser({ saved: 'session', auth: { signOut: async () => ({ error: new Error('offline') }) } });
    page.api.installAuthenticatedFetch();
    page.api.setSupportToken('A'.repeat(43));
    assert.deepEqual([...page.sessionStorage.map.values()], ['session'], 'the support token must stay out of storage');
    await page.api.signOut();
    assert.equal(page.sessionStorage.map.size, 0);
    assert.deepEqual(page.seen.visited, ['/login.html?reason=unconfirmed']);
    await page.window.fetch('/api/settings');
    assert.equal(page.seen.requests.at(-1).init.headers.has('x-support-token'), false);
});

test('a 401 clears the stored session and goes to sign-in once', async () => {
    const page = browser({ saved: 'session', respond: async () => ({ ok: false, status: 401 }) });
    page.api.installAuthenticatedFetch();
    await Promise.all([page.window.fetch('/api/settings'), page.window.fetch('/api/analytics/conferences')]);
    assert.equal(page.sessionStorage.map.size, 0);
    assert.deepEqual(page.seen.visited, ['/login.html?reason=expired']);
    assert.deepEqual(page.seen.signOuts, ['local']);
});

test('a 401 on the sign-in page never redirects to itself', async () => {
    const page = browser({ pathname: '/login.html', respond: async () => ({ ok: false, status: 401 }) });
    page.api.installAuthenticatedFetch();
    await page.window.fetch('/api/analytics/log', { method: 'POST' });
    assert.deepEqual(page.seen.visited, []);
});

test('a rejected refresh ends the session, while an unreachable provider keeps it', async () => {
    const failing = error => browser({ saved: 'session', auth: { getSession: async () => ({ data: { session: null }, error }) } });
    const rejected = failing(Object.assign(new Error('Refresh Token Not Found'), { status: 400 }));
    rejected.api.installAuthenticatedFetch();
    await assert.rejects(rejected.window.fetch('/api/settings'));
    assert.equal(rejected.sessionStorage.map.size, 0);
    assert.deepEqual(rejected.seen.visited, ['/login.html?reason=expired']);

    const offline = failing(Object.assign(new Error('Failed to fetch'), { status: 0 }));
    offline.api.installAuthenticatedFetch();
    await assert.rejects(offline.window.fetch('/api/settings'));
    assert.equal(offline.sessionStorage.map.size, 1);
    assert.deepEqual(offline.seen.visited, []);
});

test('only outages and rate limits count as transient', async () => {
    const { api } = browser();
    for (const status of [undefined, 0, 429, 500, 503]) assert.equal(api.isTransient({ status }), true, String(status));
    for (const status of [400, 401, 403]) assert.equal(api.isTransient({ status }), false, String(status));
    const unavailable = browser({ respond: async () => ({ ok: true, status: 200, json: async () => ({ accessUnavailable: true }) }) });
    await assert.rejects(unavailable.api.getWorkspaceAccount({ access_token: 'a' }), error => !unavailable.api.isTransient(error));
});
