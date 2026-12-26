import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../public/js');
const source = fs.readFileSync(path.join(publicDir, 'supportPortal.js'), 'utf8')
    .replace("import { clearSupportToken, setSupportToken, signOut } from './auth.js';", '')
    .replaceAll('export function ', 'function ');

class Element {
    constructor() {
        this.handlers = {};
        this.elements = { token: { value: 'A'.repeat(43) }, scope: { value: 'analytics:read' } };
        this.button = { disabled: false };
        this.hidden = false;
        this.textContent = '';
    }
    addEventListener(type, handler) { this.handlers[type] = handler; }
    querySelector() { return this.button; }
    reset() { this.elements.token.value = ''; }
}

function createPortal(fetch) {
    const elements = new Map();
    const clearCalls = [];
    const supportTokens = [];
    let signOutCalls = 0;
    const document = {
        getElementById(id) {
            if (!elements.has(id)) elements.set(id, new Element());
            return elements.get(id);
        }
    };
    const context = {
        document,
        fetch,
        clearSupportToken: () => clearCalls.push(true),
        setSupportToken: token => supportTokens.push(token),
        signOut: async () => { signOutCalls += 1; }
    };
    vm.runInNewContext(`${source}\nglobalThis.wireSupportPortal = wireSupportPortal;`, context);
    context.wireSupportPortal();
    return { elements, clearCalls, supportTokens, get signOutCalls() { return signOutCalls; } };
}

const response = body => ({ ok: true, json: async () => body });
const flush = () => new Promise(resolve => setImmediate(resolve));

test('support portal keeps the token out of the result UI and clears the input after a scoped read', async () => {
    const requests = [];
    const portal = createPortal(async (url, init) => {
        requests.push({ url, init });
        return response([{ id: 7, name: 'Synthetic conference' }]);
    });
    const form = portal.elements.get('support-access-form');
    form.handlers.submit({ preventDefault() {} });
    await flush();

    assert.deepEqual(portal.supportTokens, ['A'.repeat(43)]);
    assert.equal(form.elements.token.value, '');
    assert.equal(requests[0].url, '/api/analytics/conferences');
    assert.deepEqual(JSON.parse(portal.elements.get('support-access-result').textContent), [
        { id: 7, name: 'Synthetic conference' }
    ]);
    assert.equal(portal.elements.get('support-access-result').textContent.includes('A'.repeat(43)), false);
});

test('support portal clears an invalid grant and allows only the selected read endpoint', async () => {
    const requests = [];
    const portal = createPortal(async url => {
        requests.push(url);
        return { ok: false, json: async () => ({ error: 'Support access denied' }) };
    });
    const form = portal.elements.get('support-access-form');
    form.elements.scope.value = 'settings:read';
    form.handlers.submit({ preventDefault() {} });
    await flush();

    assert.deepEqual(requests, ['/api/settings']);
    assert.equal(portal.clearCalls.length, 1);
    assert.equal(portal.elements.get('support-access-status').textContent, 'Support access denied');
});

test('support portal clears token memory on sign out', async () => {
    const portal = createPortal(async () => response({}));
    await portal.elements.get('support-signout').handlers.click();
    assert.equal(portal.clearCalls.length, 1);
    assert.equal(portal.signOutCalls, 1);
});
