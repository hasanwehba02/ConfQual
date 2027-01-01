import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = name => fs.readFileSync(new URL(`../public/js/${name}`, import.meta.url), 'utf8').replaceAll('export function ', 'function ');

test('the program CSV neutralises formulas and keeps sessions without papers', () => {
    const context = { window: {} };
    vm.runInNewContext(`${read('csvExport.js')}\n${read('programView.js')}\nglobalThis.programCsv = programCsv;`, context);
    const times = { starts_local: '2028-05-10T09:00', ends_local: '2028-05-10T09:20', starts_at: '2028-05-10T07:00:00.000Z', ends_at: '2028-05-10T07:20:00.000Z' };
    const lines = context.programCsv({ time_zone: 'Europe/Berlin', sessions: [
        { ...times, title: '=HYPERLINK("x")', room: '@Hall', session_chair: '', papers: [{ ...times, title: '+Paper', authors: ['-Ada', 'Cora'], presenter: 'Cora' }] },
        { ...times, title: 'Break', room: 'Foyer', session_chair: '', papers: [] }
    ] }).split('\r\n');
    assert.equal(lines.length, 4);
    assert.ok(lines[1].startsWith(`"'=HYPERLINK(""x"")","'@Hall","",`), lines[1]);
    assert.ok(lines[1].includes(`"'+Paper","'-Ada; Cora","Cora"`), lines[1]);
    assert.ok(lines[2].startsWith('"Break","Foyer"'), lines[2]);
});

// A small page: enough of select, form and list behaviour for the program editor.
function editorPage() {
    const elements = new Map();
    class Node {
        constructor(id) { Object.assign(this, { id, dataset: {}, children: [], handlers: {}, options: [], attributes: {}, textContent: '', hidden: false }); }
        get value() { return this.kept ?? this.options[0]?.value ?? ''; }
        set value(value) { this.kept = value; }
        append(...nodes) { this.children.push(...nodes); }
        replaceChildren(...nodes) { this.children = this.options = nodes; this.kept = undefined; }
        addEventListener(type, handler) { this.handlers[type] = handler; }
        setAttribute(name, value) { this.attributes[name] = value; }
        removeAttribute(name) { delete this.attributes[name]; }
        querySelector() { return this.part ??= new Node(); }
        focus() {}
        remove() {}
        showModal() {}
        reset() { for (const field of this.elements) field.kept = undefined; this.handlers.reset?.(); }
    }
    const get = id => { if (!elements.has(id)) elements.set(id, new Node(id)); return elements.get(id); };
    const form = (id, ...names) => {
        const node = get(id);
        node.elements = names.map(name => new Node(name));
        names.forEach((name, index) => { node.elements[name] = node.elements[index]; });
        return node;
    };
    const forms = {
        room: form('program-room-form', 'name'),
        session: form('program-session-form', 'title', 'roomId', 'chairName', 'startsAt', 'endsAt'),
        slot: form('program-slot-form', 'submissionId', 'authorName', 'presenter', 'sessionId', 'startsAt', 'endsAt')
    };
    const server = { rooms: [{ id: 1, name: 'Hall A' }], hold: null };
    const fetch = async (url, { method }) => {
        if (method === 'POST') server.rooms.push({ id: 2, name: 'Hall B' });
        if (method === 'GET' && url.endsWith('/program')) await server.hold;
        const data = url.endsWith('/conferences') ? [{ draft_id: 'd', name: 'Conf', year: 2028 }] : url.endsWith('/native-program') ? []
            : url.includes('/native-program/') ? { error: 'Not published.' }
                : { time_zone: 'UTC', rooms: server.rooms, sessions: [], papers: [], published: null };
        return { ok: !data.error, status: data.error ? 404 : 200, json: async () => data };
    };
    const context = { fetch, AbortController, FormData: class { *[Symbol.iterator]() {} }, setTimeout,
        window: { Option: class { constructor(text, value) { Object.assign(this, { textContent: text, value: String(value) }); } }, confirm: () => true },
        document: { getElementById: get, createElement: () => new Node() } };
    vm.runInNewContext(`${read('programView.js')}\nwireProgramView();`, context);
    get('chair-conference').value = 'd';
    const settle = () => new Promise(resolve => setTimeout(resolve, 5));
    // The program button is added to the chair portal.
    const open = () => (get('chair-portal-dialog').part.children[0]).handlers.click();
    return { get, forms, server, open, settle };
}

test('the program editor appears only once its data has loaded', async () => {
    const { get, server, open, settle } = editorPage();
    let release;
    server.hold = new Promise(resolve => { release = resolve; });
    open();
    await settle();
    assert.equal(get('program-editor').hidden, true);
    release();
    await settle();
    assert.equal(get('program-editor').hidden, false);
});

test('adding a room keeps what is typed in the session form', async () => {
    const { get, forms, open, settle } = editorPage();
    open();
    await settle();
    forms.session.elements.title.value = 'Opening session';
    forms.session.elements.roomId.value = '1';
    forms.room.elements.name.value = 'Hall B';
    forms.room.handlers.submit({ preventDefault() {} });
    await settle();
    assert.equal(get('program-status').textContent, 'Program draft saved.');
    assert.equal(forms.room.elements.name.value, '', 'the saved form is cleared');
    assert.equal(forms.session.elements.title.value, 'Opening session');
    assert.equal(forms.session.elements.roomId.value, '1');
    assert.equal(forms.session.elements.roomId.options.length, 3);
});
