import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

class Element {
    constructor() {
        this.handlers = {};
        this.children = [];
        this.classes = new Set(['closed']);
        this.classList = {
            add: name => this.classes.add(name),
            remove: name => this.classes.delete(name),
            toggle: (name, force) => force ? this.classes.add(name) : this.classes.delete(name),
            contains: name => this.classes.has(name)
        };
        this.files = [];
        this.value = '';
        this.textContent = '';
    }
    addEventListener(name, handler) { this.handlers[name] = handler; }
    replaceChildren(...children) { this.children = children; }
    append(...children) { this.children.push(...children); }
    querySelector() { return new Element(); }
    querySelectorAll() { return []; }
    reset() {}
    focus() { this.focused = true; }
    close() { this.closed = true; }
    click() { return this.handlers.click?.(); }
    setAttribute() {}
    add() {}
    before(...nodes) { this.placedBefore = nodes; }
    scrollIntoView() {}
}

const source = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '../public/js/uploadView.js'),
    'utf8'
).replace(/^import .*;\n/gm, '').replaceAll('export function ', 'function ');

function setup(fetch, { sharedOnly = true } = {}) {
    const elements = new Map();
    const document = {
        body: new Element(),
        getElementById(id) {
            if (!elements.has(id)) elements.set(id, new Element());
            return elements.get(id);
        },
        createElement() { return new Element(); }
    };
    const window = { addEventListener(name, handler) { this[name] = handler; }, alert() {} };
    const context = { document, window, fetch, AbortController, FormData, setTimeout, console };
    vm.runInNewContext(`${source}\nglobalThis.wireUploadView = wireUploadView;`, context);
    context.wireUploadView({ sharedOnly });
    return { elements, window };
}

const response = data => ({ ok: true, status: 200, json: async () => data });
const flush = () => new Promise(resolve => setImmediate(resolve));

test('shared-only upload waits for a conference target and closes its drawer', async () => {
    const requests = [];
    const { elements, window } = setup(async url => {
        requests.push(url);
        return response({ runs: [] });
    });
    await flush();
    assert.deepEqual(requests, []);

    window['open-conference-upload']({ detail: { id: 'conference-7', name: 'Selected conference' } });
    await flush();
    assert.deepEqual(requests, ['/api/conference-access/conference-7/import-status']);
    assert.ok(elements.get('upload-drawer').classList.contains('open'));
    assert.equal(elements.get('conf-name').value, 'Selected conference');
    assert.equal(elements.get('excelFile').focused, true);

    await elements.get('close-upload-drawer').click();
    assert.ok(elements.get('upload-drawer').classList.contains('closed'));
});

test('default upload still loads legacy import history on initialization', async () => {
    const requests = [];
    setup(async url => {
        requests.push(url);
        return response({ runs: [] });
    }, { sharedOnly: false });
    await flush();
    assert.deepEqual(requests, ['/api/analytics/import-status']);
});

for (const [outcome, run] of [
    ['report', { status: 'done', reconciliation: { totals: { papers: 5, participants: 7, reviews: 9, comments: 1 } } }],
    ['failure', { status: 'error', error: 'The Reviews sheet has a value that cannot be stored.' }]
]) {
    test(`a chair without the dashboard sees the import ${outcome} in the upload drawer`, async () => {
        const { elements, window } = setup(async url => {
            if (url.endsWith('/preview-import')) return response({ canImport: true, sheets: [], mapping: {}, savedMappings: [] });
            if (url.endsWith('/process-conference')) return response({ importId: '1', pollUrl: '/poll' });
            return response(url === '/poll' ? run : { runs: [] });
        });
        window.Option = Element;
        window['open-conference-upload']({ detail: { id: '7', name: 'Selected conference' } });
        elements.get('excelFile').files = [{ name: 'synthetic.xlsx' }];
        const submit = () => elements.get('upload-form').handlers.submit({ preventDefault() {} });
        await submit();
        await submit();
        const result = elements.get('upload-result');
        assert.match(result.textContent, outcome === 'report' ? /Imported 5 papers/ : /Reviews sheet/);
        // The dashboard that holds this element by default stays hidden for this chair.
        assert.deepEqual(elements.get('upload-form').placedBefore, [result]);
    });
}

test('all chosen files are named in the drop zone and sent for the preview and the import', async () => {
    const sent = [];
    const { elements, window } = setup(async (url, options) => {
        if (options?.body) sent.push(options.body.getAll('excelFile').map(file => file.name));
        if (url.endsWith('/preview-import')) return response({ canImport: true, sheets: [], mapping: {}, savedMappings: [] });
        if (url.endsWith('/process-conference')) return response({});
        return response({ runs: [] });
    });
    window.Option = Element;
    window['open-conference-upload']({ detail: { id: '7', name: 'Selected conference' } });
    const label = new Element();
    elements.get('drop-zone').querySelector = () => label;
    const names = ['Submissions.csv', 'Authors.csv'];
    elements.get('excelFile').files = names.map(name => new File(['#'], name));
    elements.get('excelFile').handlers.change();
    assert.equal(label.textContent, 'SELECTED: Submissions.csv, Authors.csv');
    const submit = () => elements.get('upload-form').handlers.submit({ preventDefault() {} });
    await submit();
    await submit();
    assert.deepEqual(sent, [names, names]);
});

test('a failed shared import reports its error inside the open drawer', async () => {
    const { elements, window } = setup(async url => {
        if (url.endsWith('/preview-import')) return response({ canImport: true, sheets: [], mapping: {}, savedMappings: [] });
        if (url.endsWith('/process-conference')) return { ok: false, json: async () => ({ error: 'Synthetic failure' }) };
        return response({ runs: [] });
    });
    window.Option = Element;
    window['open-conference-upload']({ detail: { id: 'conference-7', name: 'Selected conference' } });
    elements.get('excelFile').files = [new Blob(['x'])];
    const submit = () => elements.get('upload-form').handlers.submit({ preventDefault() {} });
    await submit();
    await submit();
    assert.equal(elements.get('upload-result').textContent, 'Synthetic failure');
    assert.deepEqual(elements.get('upload-form').placedBefore, [elements.get('upload-result')]);
});

test('the drawer warns about missing author details and reports contradicting member names', async () => {
    const run = { status: 'done', reconciliation: {
        totals: { papers: 5, participants: 7, reviews: 9, comments: 1 },
        sheets: { reviews: { rows: 9, stored: 9, skipped: 0, nameMismatches: 2 }, comments: { rows: 1, stored: 1, skipped: 0 } }
    } };
    const { elements, window } = setup(async url => {
        if (url.endsWith('/preview-import')) return response({ canImport: true, authorWarning: 'This import has no author list.', sheets: [], mapping: {}, savedMappings: [] });
        if (url.endsWith('/process-conference')) return response({ importId: '1', pollUrl: '/poll' });
        return response(url === '/poll' ? run : { runs: [] });
    });
    window.Option = Element;
    window['open-conference-upload']({ detail: { id: '7', name: 'Selected conference' } });
    elements.get('excelFile').files = [{ name: 'synthetic.xlsx' }];
    const submit = () => elements.get('upload-form').handlers.submit({ preventDefault() {} });
    await submit();
    assert.match(elements.get('import-preview-summary').children.map(line => line.textContent).join(' '), /^Warning: This import has no author list\./);
    await submit();
    assert.match(elements.get('upload-result').textContent, /member name differs from the committee list .*: reviews \(2\)\./);
});
