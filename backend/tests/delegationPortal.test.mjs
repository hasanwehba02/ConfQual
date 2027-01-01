import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

class Element {
    constructor() { this.children = []; this.handlers = {}; this.elements = {}; this.hidden = false; this.textContent = ''; this.value = ''; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    addEventListener(name, handler) { this.handlers[name] = handler; }
    closest() { return null; }
    focus() {}
    reset() {}
}
const source = fs.readFileSync(new URL('../public/js/delegationPortal.js', import.meta.url), 'utf8')
    .replace(/^import .*$/gm, '').replaceAll('export function ', 'function ');
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

async function openPaper(contribution) {
    const elements = new Map();
    const get = id => elements.get(id) ?? elements.set(id, new Element()).get(id);
    const window = new Element();
    const actionButton = (label, onClick) => Object.assign(new Element(), { label, onClick });
    const context = vm.createContext({ window, document: { getElementById: get }, Event: class { constructor(type) { this.type = type; } },
        el: (_tag, text = '') => Object.assign(new Element(), { textContent: text }), prose: text => Object.assign(new Element(), { textContent: text }), actionButton,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({ policy: { per_reviewer: 1, per_paper: 1 }, delegations: [
            { id: 'g', email: 'helper@example.test', status: 'accepted', contribution, contributed_at: '2028-01-01T00:00:00Z', contribution_paper_version: 1 }] }) }) });
    vm.runInContext(`${source}\nwireReviewerSide();`, context);
    const field = Object.assign(new Element(), { maxLength: 40, events: 0, dispatchEvent() { this.events += 1; } });
    get('reviewer-review-form').elements.comments_to_authors = field;
    window.handlers['review-paper-opened']({ detail: { draftId: 'd', submissionId: 'p' } });
    await settle();
    const copy = get('reviewer-delegations').children[0].children.find(node => node.label === 'Copy into my draft');
    return { field, copy, status: get('reviewer-delegation-status') };
}

test('copying a contribution never replaces what the reviewer wrote', async () => {
    const { field, copy } = await openPaper('Helper text.');
    assert.equal(copy.ariaLabel, 'Copy into my draft: contribution by helper@example.test');
    copy.onClick();
    assert.equal(field.value, 'Helper text.');
    field.value = 'My own text.';
    copy.onClick();
    assert.equal(field.value, 'My own text.\n\nHelper text.');
    assert.equal(field.events, 2, 'the review form saves it as typed text');
});

test('a contribution that does not fit is not copied or cut', async () => {
    const { field, copy, status } = await openPaper('Helper text.');
    field.value = 'My own text is already quite long.';
    copy.onClick();
    assert.equal(field.value, 'My own text is already quite long.');
    assert.match(status.textContent, /Not copied/);
});
