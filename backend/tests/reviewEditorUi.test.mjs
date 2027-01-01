import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

class Element {
    constructor() { this.children = []; this.handlers = {}; this.hidden = false; this.textContent = ''; this.value = ''; }
    replaceChildren(...children) { this.children = children; }
    append(...children) { this.children.push(...children); }
    addEventListener(name, handler) { this.handlers[name] = handler; }
    showModal() {}
    focus() {}
    close() { this.closed = true; return this.handlers.close?.(); }
}
const hintSource = readFileSync(new URL('../public/js/reviewHints.js', import.meta.url), 'utf8').replaceAll('export function ', 'function ');
const source = fs.readFileSync(new URL('../public/js/reviewerPortal.js', import.meta.url), 'utf8').replaceAll('export function ', 'function ').replace(/^import .*$/m, hintSource);
const form = { version: 1, fields: [
    { name: 'recommendation', label: 'Recommendation', type: 'score', options: [{ value: 1, label: '1' }, { value: 2, label: '2' }] },
    { name: 'comments_to_authors', label: 'Comments', type: 'text', maxLength: 100, required: true }
] };
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

// Opens one paper with a small in-memory review server. Autosave timers are held until flushed.
async function openReview(rules) {
    const elements = new Map();
    const timers = new Map();
    const server = { rules, draft: null, draft_version: 0, history: [], offline: false, limited: false, loseNextSubmit: false };
    const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => structuredClone(data) });
    const fetch = async (url, { method = 'GET', body } = {}) => {
        const sent = body && JSON.parse(body);
        if (url.endsWith('/invitations')) return reply([{ id: 'i', draft_id: 'd', status: 'accepted' }]);
        if (url.endsWith('/assignments')) return reply([{ submission_id: 'p', title: 'Paper' }]);
        if (!url.endsWith('/review')) return reply({ title: 'Paper', abstract: 'Text', version: 1 });
        if (server.offline) throw new TypeError('Failed to fetch');
        if (server.limited) return { ok: false, status: 429, json: async () => { throw new SyntaxError('Not JSON'); } };
        if (method === 'GET') return reply({ form, submission_version: 1, deadline: null, open: true, draft: server.draft, hint_rules: server.rules,
            draft_version: server.draft_version, draft_saved_at: '2028-01-01T00:00:00.000Z', history: server.history, awaiting_discussion: server.locked });
        const repeat = server.history.find(row => row.requestId === sent.requestId);
        if (method === 'POST' && repeat) return reply(repeat);
        if (sent.draftVersion !== server.draft_version) return reply({ error: 'Changed elsewhere.' }, 409);
        server.draft_version += 1;
        if (method === 'PUT') {
            server.draft = sent.answers;
            return reply({ draft_version: server.draft_version, draft_saved_at: '2028-01-01T00:00:00.000Z' });
        }
        server.draft = null;
        server.history.unshift({ ...sent.answers, requestId: sent.requestId, version: server.history.length + 1, submission_version: 1,
            submitted_at: '2028-01-01T00:00:00.000Z', current_assignment: true });
        if (server.loseNextSubmit) { server.loseNextSubmit = false; throw new TypeError('Failed to fetch'); }
        return reply(server.history[0], 201);
    };
    const window = { confirm: () => true, crypto, addEventListener(name) { window.guard = name; }, removeEventListener() { window.guard = null; },
        Option: class extends Element { constructor(text, value) { super(); this.textContent = text; this.value = value; } } };
    const get = id => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); };
    vm.runInNewContext(`${source}\nwireReviewerPortal();`, { document: { getElementById: get, createElement: () => new Element() }, window, fetch,
        AbortController, setTimeout: (task, _delay, ...args) => { const id = Symbol('timer'); timers.set(id, () => task(...args)); return id; },
        clearTimeout: id => timers.delete(id) });
    get('reviewer-portal-btn').handlers.click(); await settle();
    get('reviewer-invitations').children[0].children[1].handlers.click(); await settle();
    get('reviewer-assignments').children[0].children[0].handlers.click(); await settle();
    const controls = () => get('reviewer-review-fields').children.map(label => label.children[1]);
    return { get, server, window, controls,
        text: id => get(`reviewer-review-${id}`).textContent,
        type(comment, score = '2') { controls()[0].value = score; controls()[1].value = comment; get('reviewer-review-form').handlers.input(); },
        async autosave() { const due = [...timers.values()]; timers.clear(); due.forEach(run => run()); await settle(); },
        async submit() { get('reviewer-review-form').handlers.submit({ preventDefault() {} }); await settle(); } };
}

test('typing autosaves with an explicit status, and a failed save keeps the text and tries again', async () => {
    const page = await openReview();
    page.type('First thoughts', '');
    assert.equal(page.text('status'), 'Not saved yet.');
    assert.equal(page.window.guard, 'beforeunload');
    page.server.offline = true;
    await page.autosave();
    assert.match(page.text('status'), /^Not saved: .*still here/);
    assert.equal(page.controls()[1].value, 'First thoughts');
    page.server.offline = false;
    await page.autosave();
    assert.match(page.text('status'), /^Draft saved/);
    assert.deepEqual(page.server.draft, { recommendation: null, comments_to_authors: 'First thoughts' });
    assert.equal(page.window.guard, null);
});

test('a save refused by the request limit is tried again without more typing', async () => {
    const page = await openReview();
    page.type('Kept through the limit');
    page.server.limited = true;
    await page.autosave();
    assert.match(page.text('status'), /^Not saved: .*still here/);
    page.server.limited = false;
    await page.autosave();
    assert.equal(page.server.draft.comments_to_authors, 'Kept through the limit');
});

test('a draft changed in another window is shown, never overwritten without a choice', async () => {
    const page = await openReview();
    const other = { recommendation: 1, comments_to_authors: 'Other window' };
    Object.assign(page.server, { draft: other, draft_version: 5 });
    page.type('Mine');
    await page.autosave();
    assert.deepEqual(page.server.draft, other);
    assert.equal(page.controls()[1].value, 'Mine');
    assert.equal(page.get('reviewer-review-conflict').hidden, false);
    assert.match(page.get('reviewer-review-other').children[1].textContent, /Other window/);
    await page.submit();
    assert.equal(page.server.history.length, 0, 'nothing is submitted while the choice is open');

    page.get('reviewer-review-keep').handlers.click(); await settle();
    assert.equal(page.server.draft.comments_to_authors, 'Mine');
    Object.assign(page.server, { draft: other, draft_version: 9 });
    page.type('Mine again');
    await page.autosave();
    page.get('reviewer-review-take').handlers.click();
    assert.equal(page.controls()[1].value, 'Other window');
});

test('submitting again after a lost response does not create a second version', async () => {
    const page = await openReview();
    page.type('Final');
    page.server.loseNextSubmit = true;
    await page.submit();
    assert.match(page.text('status'), /^Not submitted/);
    assert.equal(page.controls()[1].value, 'Final');
    await page.submit();
    assert.equal(page.server.history.length, 1);
    assert.match(page.text('status'), /^Version 1 submitted/);
    assert.equal(page.get('reviewer-review-history').children.length, 1);
    page.type('Revised');
    await page.submit();
    assert.deepEqual(page.server.history.map(row => row.version), [2, 1]);
});

test('a submitted review says why it cannot change before the discussion opens', async () => {
    const page = await openReview();
    page.server.locked = true;
    page.type('Final');
    await page.submit();
    assert.equal(page.get('reviewer-review-submit').disabled, true);
    assert.match(page.text('deadline'), /only while the discussion of its track is open/);
    page.type('Kept as a draft');
    await page.autosave();
    assert.equal(page.server.draft.comments_to_authors, 'Kept as a draft');
});

test('closing saves first and asks before losing unsaved text', async () => {
    const page = await openReview();
    const dialog = page.get('reviewer-portal-dialog');
    let prevented = 0;
    const event = { target: { method: 'dialog' }, preventDefault() { prevented += 1; } };
    page.type('Nearly lost');
    page.server.offline = true;
    page.window.confirm = () => false;
    dialog.handlers.submit(event); await settle();
    assert.deepEqual([prevented, dialog.closed], [1, undefined]);
    assert.equal(page.controls()[1].value, 'Nearly lost');
    page.server.offline = false;
    dialog.handlers.cancel(event); await settle();
    assert.equal(dialog.closed, true);
    assert.equal(page.server.draft.comments_to_authors, 'Nearly lost');
});

test('hints follow the text, are repeated before submitting, and never block it', async () => {
    const other = await openReview({ min_words: 4, strong_score_words: 0 });
    let asked;
    other.window.confirm = text => { asked = text; return true; };
    other.type('Too short');
    assert.deepEqual(other.get('reviewer-review-hints').children.map(item => item.textContent), ['The comments to authors have 2 words. This track expects at least 4.']);
    await other.submit();
    assert.match(asked, /^Before you submit:\nThe comments to authors have 2 words/);
    assert.equal(other.server.history.length, 1);
    other.type('This is long enough');
    assert.equal(other.get('reviewer-review-hints-section').hidden, true);
});
