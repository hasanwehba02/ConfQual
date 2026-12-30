import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

class Element {
    constructor() {
        this.children = [];
        this.handlers = {};
        this.hidden = false;
        this.disabled = false;
        this.open = false;
        this.textContent = '';
        this.value = '';
        this.dataset = {};
        this.options = this.children;
        this.selectedOptions = [];
    }
    replaceChildren(...children) { this.children = children; this.options = this.children; }
    append(...children) {
        this.children.push(...children);
        this.options = this.children;
        if (this.id === 'members-conference' && this.children.length) this.selectedOptions = [this.children[0]];
    }
    addEventListener(name, handler) { this.handlers[name] = handler; }
    click() { return this.handlers.click?.(); }
    showModal() { this.open = true; }
    focus() {}
    reset() {}
    setAttribute() {}
    querySelector() { return new Element(); }
}

const source = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '../public/js/membersView.js'),
    'utf8'
).replaceAll('export function ', 'function ');

function setup(fetch) {
    const elements = new Map();
    const document = {
        getElementById(id) {
            if (!elements.has(id)) {
                const element = new Element();
                element.id = id;
                elements.set(id, element);
            }
            return elements.get(id);
        },
        createElement() { return new Element(); }
    };
    const context = { document, window: { confirm: () => true, addEventListener() {} }, AbortController, fetch };
    vm.runInNewContext(`${source}\nglobalThis.wireMembersView = wireMembersView;`, context);
    context.wireMembersView({ conferenceOnly: true });
    return elements;
}

const response = data => ({ status: 200, ok: true, json: async () => data });
const flush = () => new Promise(resolve => setImmediate(resolve));

test('conference-only members still accept incoming invitations without legacy bootstrap lookup', async () => {
    const requests = [];
    const elements = setup(async (url, options = {}) => {
        requests.push({ url, method: options.method ?? 'GET' });
        if (url === '/api/conference-access') return response([
            { id: 'conference-1', name: 'Conference', role: 'lead_chair' }
        ]);
        if (url === '/api/conference-access/invitations') return response([
            { id: 'invitation-7', conference_name: 'Other conference', role: 'chair' }
        ]);
        if (url.endsWith('/members')) return response([
            { user_id: 'chair-1', role: 'lead_chair', is_current_user: true }
        ]);
        if (url.endsWith('/invitations')) return response([]);
        if (url.endsWith('/invitations/invitation-7/accept')) return { status: 204, ok: true };
        throw new Error(`Unexpected request: ${url}`);
    });

    await elements.get('members-btn').click();
    await flush();

    assert.ok(requests.some(request => request.url === '/api/conference-access/invitations'));
    assert.ok(!requests.some(request => request.url === '/api/conference-access/lead-chair-setup'));
    assert.equal(elements.get('members-bootstrap').hidden, true);
    const incomingButton = elements.get('members-incoming-list').children[0].children[2];
    await incomingButton.click();
    await flush();

    assert.ok(requests.some(request => request.url === '/api/conference-access/invitations/invitation-7/accept' && request.method === 'POST'));
    assert.equal(requests.filter(request => request.url === '/api/conference-access/invitations').length, 2);
    assert.equal(elements.get('members-incoming-status').textContent, 'Invitation accepted. Chair access requires MFA.');
});

test('chair invitation displays its one-time activation code for secure handoff', async () => {
    const code = 'b'.repeat(43);
    const elements = setup(async (url, options = {}) => {
        if (url === '/api/conference-access') return response([
            { id: 'conference-1', name: 'Conference', role: 'lead_chair' }
        ]);
        if (url.endsWith('/members')) return response([]);
        if (url.endsWith('/invitations') && options.method === 'POST') {
            return response({ id: 'invitation-8', activationProof: { proof: code, expiresAt: '2027-01-01T00:00:00.000Z' } });
        }
        if (url.endsWith('/invitations')) return response([]);
        throw new Error(`Unexpected request: ${url}`);
    });

    await elements.get('members-btn').click();
    await flush();
    const form = elements.get('member-invite-form');
    form.elements = { email: { value: 'chair@example.test' }, role: { value: 'chair' } };
    await form.handlers.submit({ preventDefault() {} });
    await flush();

    assert.match(elements.get('members-status').textContent, new RegExp(code));
    assert.match(elements.get('members-status').textContent, /separate trusted channel/);
    assert.match(elements.get('members-status').textContent, /shown only once/);
});

test('promoting a member to chair displays the activation code they need', async () => {
    const code = 'c'.repeat(43);
    const requests = [];
    const elements = setup(async (url, options = {}) => {
        if (url === '/api/conference-access') return response([
            { id: 'conference-1', name: 'Conference', role: 'lead_chair' }
        ]);
        if (options.method === 'PATCH') {
            requests.push({ url, body: JSON.parse(options.body) });
            return response({ activationProof: { proof: code, expiresAt: '2027-01-01T00:00:00.000Z' } });
        }
        if (url.endsWith('/members')) return response([{ user_id: 'viewer-1', role: 'viewer' }]);
        return response([]);
    });
    elements.get('members-roster').querySelectorAll = () => [];

    await elements.get('members-btn').click();
    await flush();
    await elements.get('members-roster').children[0].children[0].children[0].click();
    await flush();

    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].body, { role: 'chair' });
    assert.match(elements.get('members-status').textContent, new RegExp(code));
    assert.match(elements.get('members-status').textContent, /separate trusted channel/);
});
