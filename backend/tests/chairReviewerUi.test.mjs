import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

class Element {
    constructor() { this.children = []; this.handlers = {}; this.elements = { track: { value: 'research' }, email: { value: 'reviewer@example.test' } }; this.dataset = {}; }
    addEventListener(type, fn) { this.handlers[type] = fn; }
    replaceChildren(...items) { this.children = items; this.value = items[0]?.value || ''; }
    append(...items) { this.children.push(...items); }
    add(item) { this.children.push(item); if (this.value === undefined) this.value = item.value; }
    querySelector() { return new Element(); }
    reset() {}
    showModal() {}
}

const hintSource = readFileSync(new URL('../public/js/reviewHints.js', import.meta.url), 'utf8').replaceAll('export function ', 'function ');
const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../public/js/chairPortal.js'), 'utf8')
    .replaceAll('export function ', 'function ').replace(/^import .*$/m, hintSource)
    .replace(/^import .*$/m, 'const wireReminderEmails = () => ({ refresh() {} });')
    .replace(/^import .*$/m, readFileSync(new URL('../public/js/invitationStatus.js', import.meta.url), 'utf8').replaceAll('export const ', 'const '));

test('chair reviewer invitation posts current conference, track, and email; renders server error inline', async () => {
    const elements = new Map();
    const requests = [];
    const document = {
        getElementById(id) { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); },
        createElement() { return new Element(); }, body: { toggleAttribute() {} }, querySelectorAll() { return []; }
    };
    const window = { location: { host: 'confqual.example.test' }, Option: class { constructor(text, value) { this.textContent = text; this.value = value; } }, addEventListener() {} };
    const context = { document, window, AbortController, encodeURIComponent, fetch: async (url, init = {}) => {
        requests.push({ url, init });
        if (url.endsWith('/native-chair/invitations')) return { ok: true, json: async () => [] };
        if (url.endsWith('/conferences')) return { ok: true, json: async () => [{ draft_id: 'draft-1', name: 'Conf', year: 2028, role: 'lead_chair' }] };
        if (url.endsWith('/native-chair/invitations')) return { ok: true, json: async () => [] };
        if (url.endsWith('/submissions?page=1')) return { ok: true, json: async () => [{ id: 'paper-1', title: 'Paper' }] };
        if (url.endsWith('/submissions/paper-1')) return { ok: true, json: async () => ({ id: 'paper-1', track: 'research', title: 'Paper', abstract: 'Abstract', version: 1 }) };
        if (url.endsWith('/reviewer-invitations') && init.method === 'POST') return { ok: false, status: 409, json: async () => ({ error: 'Invitation already active.' }) };
        return { ok: true, status: 200, json: async () => [] };
    } };
    vm.runInNewContext(`${source}\nglobalThis.wireChairPortal = wireChairPortal;`, context);
    context.wireChairPortal();
    await elements.get('chair-portal-btn').handlers.click();
    await new Promise(resolve => setTimeout(resolve, 10));
    const event = { preventDefault() {} };
    elements.get('chair-reviewer-invite-form').handlers.submit(event);
    await new Promise(resolve => setImmediate(resolve));

    const post = requests.find(request => request.init.method === 'POST');
    assert.equal(post.url, '/api/conference-access/drafts/draft-1/reviewer-invitations');
    assert.deepEqual(JSON.parse(post.init.body), { track: 'research', email: 'reviewer@example.test' });
    assert.equal(elements.get('chair-portal-status').textContent, 'Invitation already active.');
});

test('chair reviewer invitation says that it was emailed and shows no code', async () => {
    const elements = new Map();
    const document = {
        getElementById(id) { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); },
        createElement() { return new Element(); }, body: { toggleAttribute() {} }, querySelectorAll() { return []; }
    };
    const window = { location: { host: 'confqual.example.test' }, Option: class { constructor(text, value) { this.textContent = text; this.value = value; } }, addEventListener() {} };
    const proof = 'a'.repeat(43);
    const context = { document, window, AbortController, encodeURIComponent, fetch: async (url, init = {}) => {
        if (url.endsWith('/native-chair/invitations')) return { ok: true, json: async () => [] };
        if (url.endsWith('/conferences')) return { ok: true, json: async () => [{ draft_id: 'draft-1', name: 'Conf', year: 2028, role: 'lead_chair' }] };
        if (url.endsWith('/submissions?page=1')) return { ok: true, json: async () => [] };
        if (url.endsWith('/reviewer-invitations') && init.method !== 'POST') return { ok: true, json: async () => [] };
        return { ok: true, status: 201, json: async () => ({
            id: 'invite-1', emailed: true, activationProof: { proof, expiresAt: '2027-01-01T00:00:00.000Z' }
        }) };
    } };
    vm.runInNewContext(`${source}\nglobalThis.wireChairPortal = wireChairPortal;`, context);
    context.wireChairPortal();
    await elements.get('chair-portal-btn').handlers.click();
    await new Promise(resolve => setImmediate(resolve));
    elements.get('chair-reviewer-invite-form').handlers.submit({ preventDefault() {} });
    await new Promise(resolve => setImmediate(resolve));

    assert.match(elements.get('chair-portal-status').textContent, /^Invitation emailed to /);
    assert.ok(!elements.get('chair-portal-status').textContent.includes(proof));
});

test('chair assigns selected paper to matching appointment and revokes it after refresh', async () => {
    const elements = new Map();
    const requests = [];
    const document = { getElementById(id) { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); }, createElement() { return new Element(); }, body: { toggleAttribute() {} }, querySelectorAll() { return []; } };
    const window = { location: { host: 'confqual.example.test' }, Option: class { constructor(text, value) { this.textContent = text; this.value = value; this.dataset = {}; } }, addEventListener() {} };
    const context = { document, window, AbortController, encodeURIComponent, fetch: async (url, init = {}) => {
        requests.push({ url, init });
        if (url.endsWith('/native-chair/invitations')) return { ok: true, json: async () => [] };
        if (url.endsWith('/conferences')) return { ok: true, json: async () => [{ draft_id: 'draft-1', name: 'Conf', year: 2028, role: 'lead_chair' }] };
        if (url.endsWith('/submissions?page=1')) return { ok: true, json: async () => [{ id: 'paper-1', title: 'Paper' }] };
        if (url.endsWith('/submissions/paper-1')) return { ok: true, json: async () => ({ id: 'paper-1', track: 'research', title: 'Paper', abstract: 'Abstract', version: 1 }) };
        if (url.endsWith('/reviewer-invitations')) return { ok: true, json: async () => [{ id: 'invite-1', track: 'research', email: 'r@example.test', status: 'accepted', appointment_id: 'appt-1' }] };
        if (url.endsWith('/reviewers/research/assignments')) return { ok: true, json: async () => url.includes('refresh') ? [] : [{ id: 'assignment-1', submission_id: 'paper-1', email: 'r@example.test' }] };
        return { ok: true, status: 204, json: async () => null };
    } };
    vm.runInNewContext(`${source}\nglobalThis.wireChairPortal = wireChairPortal;`, context);
    context.wireChairPortal();
    await elements.get('chair-portal-btn').handlers.click();
    await new Promise(resolve => setImmediate(resolve));
    const appointment = elements.get('chair-reviewer-appointment').children[1];
    assert.ok(appointment, `appointment option missing; requests: ${requests.map(request => request.url).join(', ')}`);
    elements.get('chair-reviewer-appointment').value = appointment.value;
    elements.get('chair-reviewer-appointment').selectedOptions = [appointment];
    await elements.get('chair-assign-reviewer').handlers.click();
    await new Promise(resolve => setImmediate(resolve));
    const assignmentPost = requests.find(request => request.init.method === 'POST');
    assert.equal(assignmentPost.url, '/api/conference-access/native-chair/draft-1/reviewers/research/assignments');
    assert.deepEqual(JSON.parse(assignmentPost.init.body), { submissionId: 'paper-1', appointmentId: 'appt-1' });
    const revoke = elements.get('chair-reviewer-assignments').children[0].children[0];
    await revoke.handlers.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(requests.some(request => request.init.method === 'DELETE' && request.url.endsWith('/review-assignments/assignment-1')));
});

test('chair revokes a pending reviewer invitation and refreshes the list', async () => {
    const elements = new Map(); const requests = []; let pending = true;
    const document = { getElementById(id) { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); }, createElement() { return new Element(); }, body: { toggleAttribute() {} }, querySelectorAll() { return []; } };
    const window = { location: { host: 'confqual.example.test' }, Option: class { constructor(text, value) { this.textContent = text; this.value = value; this.dataset = {}; } }, addEventListener() {} };
    const context = { document, window, AbortController, encodeURIComponent, fetch: async (url, init = {}) => {
        requests.push({ url, init });
        if (url.endsWith('/native-chair/invitations')) return { ok: true, json: async () => [] };
        if (url.endsWith('/conferences')) return { ok: true, json: async () => [{ draft_id: 'draft-1', name: 'Conf', year: 2028, role: 'lead_chair' }] };
        if (url.endsWith('/submissions?page=1')) return { ok: true, json: async () => [{ id: 'paper-1', title: 'Paper' }] };
        if (url.endsWith('/submissions/paper-1')) return { ok: true, json: async () => ({ id: 'paper-1', track: 'research', title: 'Paper', abstract: 'Abstract', version: 1 }) };
        if (url.endsWith('/reviewers/research/assignments')) return { ok: true, json: async () => [] };
        if (url.endsWith('/reviewer-invitations/invite-1') && init.method === 'DELETE') { pending = false; return { ok: true, status: 204 }; }
        if (url.endsWith('/reviewer-invitations')) return { ok: true, json: async () => pending ? [{ id: 'invite-1', track: 'research', email: 'r@example.test', status: 'pending' }] : [] };
        return { ok: true, status: 204, json: async () => null };
    } };
    vm.runInNewContext(`${source}\nglobalThis.wireChairPortal = wireChairPortal;`, context); context.wireChairPortal();
    elements.get('chair-portal-btn').handlers.click(); await new Promise(resolve => setImmediate(resolve));
    await elements.get('chair-reviewer-invitations').children[0].children[0].handlers.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(requests.some(request => request.init.method === 'DELETE' && request.url === '/api/conference-access/drafts/draft-1/reviewer-invitations/invite-1'));
    assert.equal(elements.get('chair-reviewer-invitations').children.length, 0);
    assert.equal(requests.filter(request => request.url.endsWith('/reviewer-invitations') && request.init.method === 'GET').length, 2);
});

test('chair resends a pending invitation', async () => {
    const elements = new Map(); const requests = []; let current = 'invite-1';
    const document = { getElementById(id) { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); }, createElement() { return new Element(); }, body: { toggleAttribute() {} }, querySelectorAll() { return []; } };
    const window = { location: { host: 'confqual.example.test' }, Option: class { constructor(text, value) { this.textContent = text; this.value = value; this.dataset = {}; } }, addEventListener() {} };
    const context = { document, window, AbortController, encodeURIComponent, fetch: async (url, init = {}) => {
        requests.push({ url, init });
        if (url.endsWith('/native-chair/invitations')) return { ok: true, json: async () => [] };
        if (url.endsWith('/conferences')) return { ok: true, json: async () => [{ draft_id: 'draft-1', name: 'Conf', year: 2028, role: 'lead_chair' }] };
        if (url.endsWith('/submissions?page=1')) return { ok: true, json: async () => [{ id: 'paper-1', title: 'Paper' }] };
        if (url.endsWith('/submissions/paper-1')) return { ok: true, json: async () => ({ id: 'paper-1', track: 'research', title: 'Paper', abstract: 'Abstract', version: 1 }) };
        if (url.endsWith('/reviewers/research/assignments')) return { ok: true, json: async () => [] };
        if (url.endsWith('/reviewer-invitations/invite-1/resend')) {
            current = 'invite-2';
            return { ok: true, status: 201, json: async () => ({ id: current, activationProof: { proof: 'NEW-CODE', expiresAt: '2028-01-01T00:00:00Z' } }) };
        }
        if (url.endsWith('/reviewer-invitations')) return { ok: true, json: async () => [{ id: current, track: 'research', email: 'r@example.test', status: 'pending' }] };
        return { ok: true, status: 204, json: async () => null };
    } };
    vm.runInNewContext(`${source}\nglobalThis.wireChairPortal = wireChairPortal;`, context); context.wireChairPortal();
    elements.get('chair-portal-btn').handlers.click(); await new Promise(resolve => setImmediate(resolve));
    const resend = elements.get('chair-reviewer-invitations').children[0].children[1];
    assert.equal(resend.textContent, 'Resend invitation');
    await resend.handlers.click();
    await new Promise(resolve => setImmediate(resolve));
    const posts = requests.filter(request => request.init.method === 'POST');
    assert.deepEqual(posts.map(request => request.url), ['/api/conference-access/drafts/draft-1/reviewer-invitations/invite-1/resend']);
    assert.equal(requests.filter(request => request.url.endsWith('/reviewer-invitations')).length, 2);
    assert.match(elements.get('chair-portal-status').textContent, /no email was sent/);
});

test('chair confirms before revoking reviewer access, and sees why a revocation was refused', async () => {
    const elements = new Map(); const requests = []; const prompts = []; let active = true; let confirmed = false; let refuse = true; let denied = null;
    const document = { getElementById(id) { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); }, createElement() { return new Element(); }, body: { toggleAttribute() {} }, querySelectorAll() { return []; } };
    const window = { location: { host: 'confqual.example.test' }, confirm(text) { prompts.push(text); return confirmed; },
        Option: class { constructor(text, value) { this.textContent = text; this.value = value; this.dataset = {}; } }, addEventListener() {} };
    const context = { document, window, AbortController, encodeURIComponent, fetch: async (url, init = {}) => {
        requests.push({ url, init });
        if (url.endsWith('/conferences')) return { ok: true, json: async () => [{ draft_id: 'draft-1', name: 'Conf', year: 2028, role: 'chair' }] };
        if (init.method === 'DELETE') {
            if (refuse) return { ok: false, status: 404, json: async () => ({ error: 'A conflict may prevent this.' }) };
            active = false;
            return { ok: true, status: 204 };
        }
        if (url.endsWith('/reviewer-invitations')) return { ok: true, json: async () => active ? [{ id: 'invite-1', track: 'research', email: 'r@example.test', status: 'accepted', appointment_id: 'appt-1', revocation_denied: denied }] : [] };
        return { ok: true, status: 200, json: async () => [] };
    } };
    vm.runInNewContext(`${source}\nglobalThis.wireChairPortal = wireChairPortal;`, context); context.wireChairPortal();
    const settle = () => new Promise(resolve => setTimeout(resolve, 5));
    elements.get('chair-portal-btn').handlers.click(); await settle();
    const list = elements.get('chair-reviewer-invitations');
    const deletes = () => requests.filter(request => request.init.method === 'DELETE').map(request => request.url);
    const press = async () => { list.children[0].children[0].handlers.click(); await settle(); };

    assert.equal(list.children[0].children[0].textContent, 'Revoke reviewer access');
    await press();
    assert.match(prompts[0], /r@example\.test/);
    assert.match(prompts[0], /Chair invitations are not affected/);
    assert.deepEqual(deletes(), [], 'cancelling the prompt changes nothing');

    confirmed = true;
    await press();
    assert.deepEqual(deletes(), ['/api/conference-access/native-chair/draft-1/reviewer-appointments/appt-1']);
    assert.equal(elements.get('chair-portal-status').textContent, 'A conflict may prevent this.');
    assert.equal(list.children.length, 1);

    denied = 'A conflict may prevent this.';
    elements.get('chair-portal-btn').handlers.click(); await settle();
    assert.deepEqual(list.children[0].children, [denied], 'the reason replaces the button');

    denied = null; refuse = false;
    elements.get('chair-portal-btn').handlers.click(); await settle();
    await press();
    assert.equal(list.children.length, 0);
    assert.match(elements.get('chair-portal-status').textContent, /Reviewer access revoked/);
});

test('closing and reopening during a paper response cannot render stale data', async () => {
    const elements = new Map(); let itemCalls = 0;
    const document = { getElementById(id) { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); }, createElement() { return new Element(); }, body: { toggleAttribute() {} }, querySelectorAll() { return []; } };
    const window = { location: { host: 'confqual.example.test' }, Option: class { constructor(text, value) { this.textContent = text; this.value = value; this.dataset = {}; } }, addEventListener() {} };
    const context = { document, window, AbortController, encodeURIComponent, fetch: async url => {
        if (url.endsWith('/native-chair/invitations')) return { ok: true, json: async () => [] };
        if (url.endsWith('/conferences')) return { ok: true, json: async () => [{ draft_id: 'draft-1', name: 'Conf', year: 2028, role: 'lead_chair' }] };
        if (url.endsWith('/submissions?page=1')) return { ok: true, json: async () => [{ id: 'paper-1', title: 'Paper' }] };
        if (url.endsWith('/submissions/paper-1')) {
            itemCalls += 1;
            if (itemCalls === 1) return new Promise(resolve => setTimeout(() => resolve({ ok: true, json: async () => ({ title: 'Stale paper', abstract: 'old', version: 1 }) }), 10));
            return { ok: true, json: async () => ({ title: 'Current paper', abstract: 'new', version: 2 }) };
        }
        if (url.endsWith('/reviewer-invitations')) return { ok: true, json: async () => [] };
        return { ok: true, json: async () => [] };
    } };
    vm.runInNewContext(`${source}\nglobalThis.wireChairPortal = wireChairPortal;`, context); context.wireChairPortal();
    elements.get('chair-portal-btn').handlers.click(); await new Promise(resolve => setTimeout(resolve, 5));
    elements.get('chair-portal-dialog').handlers.close();
    elements.get('chair-portal-btn').handlers.click(); await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(elements.get('chair-paper-title').textContent, 'Current paper');
    assert.equal(elements.get('chair-paper-abstract').textContent, 'new');
});

test('chair invitations name the conference and role, and reload after an accept or a refusal', async () => {
    const elements = new Map(); let refuse = true;
    let rows = [{ id: 'invite-2', draft_id: 'draft-2', name: 'Second', year: 2027, status: 'pending', expires_at: '2027-01-01T00:00:00.000Z' }];
    const conferences = [{ draft_id: 'draft-1', name: 'First', year: 2027, role: 'lead_chair' }];
    const document = { getElementById(id) { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); }, createElement() { return new Element(); }, body: { toggleAttribute() {} }, querySelectorAll() { return []; } };
    const window = { location: { host: 'confqual.example.test' }, Option: class { constructor(text, value) { this.textContent = text; this.value = value; this.dataset = {}; } }, addEventListener() {} };
    const context = { document, window, AbortController, encodeURIComponent, fetch: async (url, init = {}) => {
        if (url.endsWith('/native-chair/invitations')) return { ok: true, json: async () => rows };
        if (url.endsWith('/conferences')) return { ok: true, json: async () => conferences };
        if (init.method === 'POST' && refuse) {
            rows = [];
            return { ok: false, status: 409, json: async () => ({ error: 'Ask the chair for a new one.' }) };
        }
        if (init.method === 'POST') {
            rows = [{ ...rows[0], status: 'accepted' }];
            conferences.push({ draft_id: 'draft-2', name: 'Second', year: 2027, role: 'chair' });
            return { ok: true, status: 204 };
        }
        return { ok: true, json: async () => [] };
    } };
    vm.runInNewContext(`${source}\nglobalThis.wireChairPortal = wireChairPortal;`, context); context.wireChairPortal();
    const settle = () => new Promise(resolve => setTimeout(resolve, 5));
    const list = elements.get('chair-invitations');
    const offer = rows;
    elements.get('chair-portal-btn').handlers.click(); await settle();
    assert.match(list.children[0].textContent, /^Second \(2027\) · Assisting chair · Pending, expires /);
    list.children[0].children[0].handlers.click(); await settle();
    assert.match(list.textContent, /No chair invitations/);
    assert.equal(elements.get('chair-portal-status').textContent, 'Ask the chair for a new one.');

    refuse = false; rows = offer;
    elements.get('chair-portal-btn').handlers.click(); await settle();
    list.children[0].children[0].handlers.click(); await settle();
    assert.equal(list.children[0].textContent.trim(), 'Second (2027) · Assisting chair · Accepted, access active');
    assert.equal(elements.get('chair-conference').value, 'draft-2', 'the accepted conference is selected');
    assert.equal(elements.get('chair-portal-status').textContent, 'You are now an assisting chair of Second (2027).');
    elements.get('chair-portal-btn').handlers.click(); await settle();
    assert.equal(elements.get('chair-conference').value, 'draft-2', 'and stays selected on reopening');
});

test('a chair extends the submission deadline from the chair page', async () => {
    const elements = new Map(); const requests = [];
    const document = { getElementById(id) { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); }, createElement() { return new Element(); }, body: { toggleAttribute() {} }, querySelectorAll() { return []; } };
    const window = { location: { host: 'confqual.example.test' }, confirm: () => true, Option: class { constructor(text, value) { this.textContent = text; this.value = value; this.dataset = {}; } }, addEventListener() {} };
    const context = { document, window, AbortController, encodeURIComponent, fetch: async (url, init = {}) => {
        requests.push({ url, init });
        if (url.endsWith('/conferences')) return { ok: true, json: async () => [{ draft_id: 'draft-1', name: 'Conf', year: 2028, role: 'chair' }] };
        if (url.endsWith('/drafts/draft-1/deadlines')) return { ok: true, json: async () => [{ track: 'research', deadline: '2028-01-01T00:00:00.000Z', extensions: [{ despite_conflict: true }] }] };
        if (init.method === 'POST') return { ok: true, json: async () => ({}) };
        return { ok: true, json: async () => [] };
    } };
    vm.runInNewContext(`${source}\nglobalThis.wireChairPortal = wireChairPortal;`, context); context.wireChairPortal();
    elements.get('chair-portal-btn').handlers.click(); await new Promise(resolve => setImmediate(resolve));
    assert.match(elements.get('chair-submission-deadlines').textContent, /Research Papers: submissions close .*despite a conflict/);
    const form = elements.get('chair-submission-deadline-form');
    Object.assign(form, { elements: { track: { value: 'research' }, deadline: { value: '2028-02-01T12:00' } }, reset() {} });
    form.handlers.submit({ preventDefault() {} }); await new Promise(resolve => setImmediate(resolve));
    const { url, init } = requests.find(request => request.init.method === 'POST');
    assert.equal(url, '/api/conference-access/drafts/draft-1/tracks/research/deadline-extension');
    assert.deepEqual(JSON.parse(init.body), { currentDeadline: '2028-01-01T00:00:00.000Z', deadline: '2028-02-01T12:00:00.000Z' });
});
