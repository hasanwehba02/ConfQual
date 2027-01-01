import test from 'node:test';
import { readFileSync } from 'node:fs';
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
        this.textContent = '';
        this.classList = { add() {}, remove() {} };
    }
    replaceChildren(...children) { this.children = children; }
    append(...children) { this.children.push(...children); }
    addEventListener(name, handler) { this.handlers[name] = handler; }
    click() { return this.handlers.click?.(); }
    showModal() {}
}

const hintSource = readFileSync(new URL('../public/js/reviewHints.js', import.meta.url), 'utf8').replaceAll('export function ', 'function ');
const source = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '../public/js/reviewerPortal.js'),
    'utf8'
).replaceAll('export function ', 'function ').replace(/^import .*$/m, hintSource);

function setup(fetch) {
    const elements = new Map();
    const document = {
        getElementById(id) {
            if (!elements.has(id)) elements.set(id, new Element());
            return elements.get(id);
        },
        createElement() { return new Element(); }
    };
    const context = {
        document,
        AbortController,
        encodeURIComponent,
        fetch
    };
    vm.runInNewContext(`${source}\nglobalThis.wireReviewerPortal = wireReviewerPortal;`, context);
    context.wireReviewerPortal();
    return elements;
}

const response = data => ({ status: 200, ok: true, json: async () => data });
const flush = () => new Promise(resolve => setImmediate(resolve));

test('reviewer invitation content is inserted as text and actions are explicit', async () => {
    const requests = [];
    const elements = setup(async url => {
        requests.push(url);
        return response([{
            id: 'invite-1', draft_id: 'draft-1', name: '<img src=x>', year: 2028,
            track: 'research', status: 'pending'
        }]);
    });
    await elements.get('reviewer-portal-btn').click();
    await flush();

    const invitations = elements.get('reviewer-invitations');
    assert.equal(requests[0], '/api/conference-access/native-reviewers/invitations');
    assert.equal(invitations.children.length, 1);
    assert.equal(invitations.children[0].children[0], '<img src=x> (2028) · Research Papers · pending ');
    assert.deepEqual(invitations.children[0].children.slice(1).map(button => button.textContent), [
        'Accept invitation', 'Decline invitation'
    ]);
});

test('accept reloads invitations and exposes assigned papers', async () => {
    const requests = [];
    let accepted = false;
    const elements = setup(async url => {
        requests.push(url);
        if (url.endsWith('/invitations')) return response([{
            id: 'invite-1', draft_id: 'draft-1', name: 'Conference', year: 2028,
            track: 'research', status: accepted ? 'accepted' : 'pending'
        }]);
        if (url.endsWith('/accept')) { accepted = true; return response({}); }
        if (url.endsWith('/assignments')) return response([{ submission_id: 'paper-1', title: 'Paper' }]);
        throw new Error(`Unexpected request: ${url}`);
    });
    await elements.get('reviewer-portal-btn').click();
    await flush();
    await elements.get('reviewer-invitations').children[0].children[1].click();
    await flush();

    assert.equal(requests.filter(url => url.endsWith('/invitations')).length, 2);
    assert.ok(requests.includes('/api/conference-access/native-reviewers/invitations/invite-1/accept'));
    assert.ok(requests.includes('/api/conference-access/native-reviewers/draft-1/assignments'));
    assert.equal(elements.get('reviewer-assignments').children[0].children[0].textContent, 'Paper');
});

test('decline errors leave the invitation actions usable', async () => {
    const elements = setup(async url => {
        if (url.endsWith('/invitations')) return response([{
            id: 'invite-1', draft_id: 'draft-1', name: 'Conference', year: 2028,
            track: 'research', status: 'pending'
        }]);
        return { status: 409, ok: false, json: async () => ({ error: 'Invitation is no longer pending.' }) };
    });
    await elements.get('reviewer-portal-btn').click();
    await flush();
    const decline = elements.get('reviewer-invitations').children[0].children[2];
    await decline.click();
    await flush();

    assert.equal(elements.get('reviewer-portal-status').textContent, 'Invitation is no longer pending.');
    assert.equal(decline.disabled, false);
    assert.equal(elements.get('reviewer-invitations').children.length, 1);
});

test('failed paper loads hide any previously displayed paper', async () => {
    const elements = setup(async url => {
        if (url.endsWith('/invitations')) return response([{
            id: 'invite-1', draft_id: 'draft-1', name: 'Conference', year: 2028,
            track: 'research', status: 'accepted'
        }]);
        if (url.endsWith('/assignments')) return response([
            { submission_id: 'paper-1', title: 'First paper' },
            { submission_id: 'paper-2', title: 'Second paper' }
        ]);
        if (url.endsWith('/paper-1')) return response({ title: 'Loaded paper', abstract: 'text', version: 1 });
        return { status: 404, ok: false, json: async () => ({ error: 'Paper unavailable.' }) };
    });
    await elements.get('reviewer-portal-btn').click();
    await flush();
    await elements.get('reviewer-invitations').children[0].children[1].click();
    await flush();
    const papers = elements.get('reviewer-assignments').children;
    await papers[0].children[0].click();
    await flush();
    assert.equal(elements.get('reviewer-paper-detail').hidden, false);
    await papers[1].children[0].click();
    await flush();

    assert.equal(elements.get('reviewer-paper-detail').hidden, true);
    assert.equal(elements.get('reviewer-portal-status').textContent, 'Paper unavailable.');
});

test('closing the portal while paper data is pending prevents rendering it', async () => {
    const elements = setup(async url => {
        if (url.endsWith('/invitations')) return response([{
            id: 'invite-1', draft_id: 'draft-1', name: 'Conference', year: 2028,
            track: 'research', status: 'accepted'
        }]);
        if (url.endsWith('/assignments')) return response([{ submission_id: 'paper-1', title: 'Paper' }]);
        return new Promise(resolve => setTimeout(() => resolve(response({ title: 'Late paper', abstract: 'text', version: 1 })), 10));
    });
    await elements.get('reviewer-portal-btn').click();
    await flush();
    await elements.get('reviewer-invitations').children[0].children[1].click();
    await flush();
    await elements.get('reviewer-assignments').children[0].children[0].click();
    elements.get('reviewer-portal-dialog').handlers.close();
    await new Promise(resolve => setTimeout(resolve, 20));

    assert.equal(elements.get('reviewer-paper-title').textContent, '');
    assert.equal(elements.get('reviewer-paper-detail').hidden, true);
});
