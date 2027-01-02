import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const strip = text => text.replace(/^import .*;$/gm, '')
    .replaceAll('export async function ', 'async function ')
    .replaceAll('export function ', 'function ');
const read = async name => strip(await readFile(new URL(`../public/js/${name}`, import.meta.url), 'utf8'));
const [authSource, loginSource, mainSource] = await Promise.all(['auth.js', 'login.js', 'main.js'].map(read));

const viewer = { role: 'viewer', conferenceOnly: true, mfaRequired: false, aal: 'aal1' };
const admin = { role: 'admin', mfaRequired: true, trustedSetupApproved: true, approvedTotpFactorId: 'pinned' };
const failure = (message, status) => Object.assign(new Error(message), { status });

function element() {
    const node = {
        hidden: true, disabled: false, textContent: '', handlers: {}, elements: {},
        classList: { add() {}, remove() {} },
        addEventListener(name, handler) { node.handlers[name] = handler; },
        querySelector: () => element(), reset() {}, click() {}
    };
    return node;
}

// Runs the real start-up code against a synthetic provider and context endpoint.
async function load({ path = '/', kept = new Map(), session = null, context = async () => viewer, auth = {} } = {}) {
    const elements = new Map();
    const get = id => elements.get(id) ?? elements.set(id, element()).get(id);
    const seen = { mfa: 0, workspace: 0, contexts: 0, visited: [], signOuts: 0, reloads: 0 };
    const location = new URL(path, 'https://app.example');
    const saved = new Map(session ? [['confqual-session', JSON.stringify(session)]] : []);
    const client = { auth: {
        getSession: async () => ({ data: { session: JSON.parse(saved.get('confqual-session') ?? 'null') }, error: null }),
        signOut: async () => { seen.signOuts += 1; return { error: null }; },
        ...auth
    } };
    const window = {
        Headers, Request, addEventListener() {},
        location: { get href() { return location.href; }, get pathname() { return location.pathname; }, origin: location.origin,
            replace: url => seen.visited.push(url), reload: () => { seen.reloads += 1; } },
        history: { replaceState: (_state, _title, url) => { location.href = new URL(url, location).href; } },
        localStorage: { getItem: key => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value), removeItem: key => kept.delete(key) },
        sessionStorage: { setItem: (key, value) => saved.set(key, value), getItem: key => saved.get(key) ?? null, removeItem: key => saved.delete(key) },
        supabase: { createClient: () => client },
        fetch: async (url, options) => {
            if (options?.method === 'POST' && url.endsWith('/join')) { seen.visited.push(url); return { ok: true, status: 200, json: async () => ({}) }; }
            if (url === '/api/auth/config') return { ok: true, status: 200, json: async () => ({ url: 'https://synthetic.supabase.co', publishableKey: 'key' }) };
            seen.contexts += 1;
            const body = await context();
            const status = body instanceof Error ? body.status : 200;
            return { ok: status === 200, status, json: async () => (status === 200 ? body : { error: body.message }) };
        }
    };
    const noop = () => {};
    const wires = Object.fromEntries([...mainSource.matchAll(/\b((?:wire|attach|check)[A-Z]\w+)\(/g)]
        .filter(([, name]) => name !== 'wireLogin').map(([, name]) => [name, noop]));
    const sandbox = vm.createContext({
        ...wires, window, URL, URLSearchParams, Headers, JSON,
        document: { title: 'ConfQual | Analytics', body: element(), getElementById: get },
        fetch: (...args) => window.fetch(...args),
        askForAiUsePolicy: async accepted => { seen.accept = accepted; },
        initializeMfa: async () => { seen.mfa += 1; }
    });
    vm.runInContext(`${authSource}\n{ ${loginSource}\nglobalThis.wireLogin = wireLogin; globalThis.consumeAuthCallback = consumeAuthCallback; }\n${mainSource}`, sandbox);
    for (let i = 0; i < 20; i += 1) await new Promise(setImmediate);
    const visible = () => ['restore-view', 'login-view', 'mfa-view', 'policy-view', 'workspace-view'].filter(id => !get(id).hidden);
    return { get, seen, saved, visible, location };
}

test('reloading with a verified session asks the server and reopens the workspace', async () => {
    const page = await load({ session: { access_token: 'aal2', user: {} }, context: async () => ({ ...viewer, mfaRequired: true, approvedFactorVerified: true, aal: 'aal2' }) });
    assert.deepEqual(page.visible(), ['workspace-view']);
    assert.equal(page.seen.contexts, 1);
    assert.equal(page.seen.mfa, 0);
});

test('reloading with a pending authenticator step resumes there', async () => {
    const page = await load({ path: '/mfa.html', session: { access_token: 'aal1', user: {} }, context: async () => admin });
    assert.deepEqual(page.visible(), ['mfa-view']);
    assert.equal(page.seen.mfa, 1);
});

test('a verified account still waiting for operator approval does not reach the workspace by reloading', async () => {
    const page = await load({ session: { access_token: 'aal2', user: {} },
        context: async () => ({ role: 'admin', mfaRequired: true, mfaSetupAuthorized: true, trustedSetupApproved: false, approvedFactorVerified: false, aal: 'aal2', totpVerified: true }) });
    assert.deepEqual(page.visible(), ['mfa-view']);
});

test('an account that has not accepted the current AI-use policy is asked before anything opens', async () => {
    let aiUsePolicyAccepted = false;
    const page = await load({ session: { access_token: 'a', user: {} }, context: async () => ({ ...viewer, aiUsePolicyAccepted }) });
    assert.deepEqual(page.visible(), ['policy-view']);
    aiUsePolicyAccepted = true;
    await page.seen.accept();
    assert.deepEqual(page.visible(), ['workspace-view']);
});

test('a submission link survives signing up and is used once, after the authenticator', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const kept = new Map();
    const before = await load({ path: `/?submit=${id}`, kept });
    assert.deepEqual([before.visible(), kept.get('confqual-submit')], [['login-view'], id]);
    const waiting = await load({ kept, session: { access_token: 'aal1', user: {} }, context: async () => admin });
    assert.deepEqual([waiting.visible(), waiting.seen.visited], [['mfa-view'], []]);
    const page = await load({ kept, session: { access_token: 'aal2', user: {} }, context: async () => viewer });
    assert.deepEqual(page.visible(), ['workspace-view']);
    assert.deepEqual(page.seen.visited, [`/api/conference-access/native-author/${id}/join`]);
    assert.equal(kept.size, 0);
    await load({ path: '/?submit=<script>', kept });
    assert.equal(kept.size, 0, 'only a conference id is remembered');
});

test('no stored session shows sign-in without calling the context endpoint', async () => {
    const page = await load();
    assert.deepEqual(page.visible(), ['login-view']);
    assert.equal(page.seen.contexts, 0);
    assert.equal(page.get('login-message').textContent, '');
});

test('a revoked session, or an account that lost its access, is cleared and explained at sign-in', async () => {
    for (const [context, message] of [
        [async () => failure('Invalid or expired session', 401), /session has ended/],
        [async () => failure('Forbidden', 403), /Forbidden/]
    ]) {
        const page = await load({ session: { access_token: 'old', user: {} }, context });
        assert.deepEqual(page.visible(), ['login-view']);
        assert.equal(page.saved.size, 0);
        assert.match(page.get('login-message').textContent, message);
        assert.deepEqual(page.seen.visited, []);
    }
});

test('a session the provider rejected while restoring is explained at sign-in', async () => {
    const page = await load({ session: { access_token: 'old', user: {} }, auth: { getSession: async () => ({ data: { session: null }, error: null }) } });
    assert.deepEqual(page.visible(), ['login-view']);
    assert.match(page.get('login-message').textContent, /session has ended/);
});

test('an outage keeps the session and offers a retry', async () => {
    const page = await load({ session: { access_token: 'aal1', user: {} }, context: async () => failure('Service unavailable', 503) });
    assert.deepEqual(page.visible(), ['restore-view']);
    assert.equal(page.get('restore-actions').hidden, false);
    assert.equal(page.saved.size, 1);
    assert.equal(page.seen.signOuts, 0);
    page.get('restore-retry').handlers.click();
    assert.equal(page.seen.reloads, 1);
    assert.equal(page.saved.size, 1);
});

test('sign-in explains why the last session ended using fixed text only', async () => {
    const expired = await load({ path: '/login.html?reason=expired' });
    assert.match(expired.get('login-message').textContent, /session has ended/);
    assert.equal(expired.location.search, '');
    const crafted = await load({ path: '/login.html?reason=constructor' });
    assert.equal(crafted.get('login-message').textContent, '');
});

test('an expired confirmation link explains itself at sign-in', async () => {
    const page = await load({ path: '/login.html#error=access_denied&error_description=Call+this+number' });
    assert.deepEqual(page.visible(), ['login-view']);
    assert.match(page.get('login-message').textContent, /expired link/);
    assert.doesNotMatch(page.get('login-message').textContent, /number/);
});

test('a recovery link that lands on another page never signs in without a new password', async () => {
    const page = await load({ path: '/#access_token=a&refresh_token=b&type=recovery' });
    assert.deepEqual(page.seen.visited, ['/reset-password.html#access_token=a&refresh_token=b&type=recovery']);
    assert.equal(page.seen.contexts, 0);
    assert.deepEqual(page.visible(), []);
});
