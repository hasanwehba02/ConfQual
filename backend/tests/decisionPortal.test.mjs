import assert from 'node:assert/strict';
import test from 'node:test';

class Element {
    constructor() { this.children = []; this.handlers = {}; this.style = {}; this.elements = {}; this.dataset = {}; this.textContent = ''; }
    addEventListener(type, fn) { this.handlers[type] = fn; }
    replaceChildren(...items) { this.children = items; this.textContent = ''; }
    append(...items) { this.children.push(...items); }
    querySelectorAll() { return this.children.map(item => item.children[0].children[0]).filter(box => box.checked); }
    reset() {}
    showModal() {}
    get text() { return this.textContent + this.children.map(child => child.text ?? child).join(' '); }
}

test('a chair releases only what was previewed, after confirming', async t => {
    const elements = new Map();
    const get = id => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); };
    const posts = [];
    let confirmed = false;
    const prompts = [];
    const content = { outcome: 'accept', message: 'Welcome', update: true, reviews: [{ label: 'Review 1', comments: 'Clear' }] };
    const previews = [
        { submissionId: 'a', title: 'Paper A', status: 'ready', version: 2, contentHash: 'hash', content, notification: { subject: 'S', body: 'B' } },
        { submissionId: 'b', title: 'Paper B', status: 'paper_changed', version: 1 }
    ];
    const saved = { document: globalThis.document, window: globalThis.window, fetch: globalThis.fetch };
    t.after(() => Object.assign(globalThis, saved));
    globalThis.document = { getElementById: get, createElement: () => new Element() };
    globalThis.window = { crypto: globalThis.crypto, confirm(text) { prompts.push(text); return confirmed; } };
    globalThis.fetch = async (url, init = {}) => {
        if (init.method === 'POST') posts.push([url, JSON.parse(init.body)]);
        const body = url.endsWith('/decision-preview') ? previews
            : url.endsWith('/decision-releases') ? [{ title: 'Paper A', status: 'released' }]
                : url.includes('/decisions?') ? [{ id: 'a', title: 'Paper A', reviews: 1, version: 2, outcome: 'accept' },
                    { id: 'b', title: 'Paper B', reviews: 0, version: 1, outcome: 'reject', paper_changed: true }] : [];
        return { ok: true, json: async () => body };
    };
    const settle = () => new Promise(resolve => setTimeout(resolve, 5));
    const { wireDecisionPortal } = await import('../public/js/decisionPortal.js');
    wireDecisionPortal();
    get('chair-conference').value = 'draft';
    get('chair-open-decisions').handlers.click();
    await settle();
    const [first, second] = get('decisions-papers').children;
    assert.match(second.text, /revised the paper after this decision/);
    assert.equal(second.children[0].children[0].disabled, true);
    first.children[0].children[0].checked = true;

    get('decisions-preview').handlers.click();
    await settle();
    assert.match(get('decisions-preview-list').text, /updates an earlier decision.*Accepted.*Welcome.*Review 1.*Clear/);
    get('decisions-release').handlers.click();
    await settle();
    assert.match(prompts[0], /Release 1 decision to the authors now/);
    assert.equal(posts.length, 1, 'cancelling releases nothing');
    confirmed = true;
    get('decisions-release').handlers.click();
    await settle();
    assert.deepEqual(posts[1], ['/api/conference-access/native-chair/draft/decision-releases',
        { papers: [{ submissionId: 'a', version: 2, contentHash: 'hash' }] }]);
    assert.match(get('decisions-results').text, /Paper A: Released to the authors/);
    get('decisions-release').handlers.click();
    await settle();
    assert.equal(posts.length, 2, 'the preview is spent');
});

test('a chair who became conflicted sees why nothing was released, and the open paper closes', async t => {
    const elements = new Map();
    const get = id => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); };
    let conflicted = false;
    const saved = { document: globalThis.document, window: globalThis.window, fetch: globalThis.fetch };
    t.after(() => Object.assign(globalThis, saved));
    globalThis.document = { getElementById: get, createElement: () => new Element() };
    globalThis.window = { crypto: globalThis.crypto, confirm: () => true };
    globalThis.fetch = async url => {
        if (conflicted && url.includes('/decisions/a')) return { ok: false, json: async () => ({ error: 'Paper unavailable.' }) };
        const body = url.endsWith('/decision-preview')
            ? [{ submissionId: 'a', title: 'Paper A', status: 'ready', version: 1, contentHash: 'hash', content: { outcome: 'accept', reviews: [] }, notification: {} }]
            : url.endsWith('/decision-releases') ? [{ submissionId: 'a', status: 'unavailable' }]
                : url.endsWith('/discussion') ? { messages: [], rebuttals: [], meta_reviews: [] }
                    : url.endsWith('/decisions/a') ? { id: 'a', title: 'Paper A', version: 1, reviews: [], decisions: [] }
                        : url.includes('/decisions?') ? [{ id: 'a', title: 'Paper A', reviews: 0, version: 1, outcome: 'accept' }] : [];
        return { ok: true, json: async () => body };
    };
    const settle = () => new Promise(resolve => setTimeout(resolve, 5));
    get('decisions-paper-title').focus = () => {};
    get('decisions-detail').hidden = true;
    const { wireDecisionPortal } = await import('../public/js/decisionPortal.js');
    wireDecisionPortal();
    get('chair-conference').value = 'draft';
    get('chair-open-decisions').handlers.click();
    await settle();
    const [row] = get('decisions-papers').children;
    row.children[1].handlers.click();
    await settle();
    assert.equal(get('decisions-detail').hidden, false);
    row.children[0].children[0].checked = true;
    get('decisions-preview').handlers.click();
    await settle();
    conflicted = true;
    get('decisions-release').handlers.click();
    await settle();
    assert.match(get('decisions-results').text, /Unavailable paper: Not released.*invite an assisting chair in Conference setup/);
    assert.match(get('decisions-status').textContent, /0 of 1 released/);
    assert.equal(get('decisions-detail').hidden, true);
});
