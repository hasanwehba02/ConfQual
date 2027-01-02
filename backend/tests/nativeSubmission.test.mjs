import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import http from 'node:http';
import appModule from '../app.js';
import db from '../config/database.js';
import policyModule from '../services/trackPolicy.js';
import auth from '../middleware/auth.js';

const { trackTemplates } = policyModule;

test('native submission revisions, receipts, private files, and verified coauthor claims', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires disposable migrated PostgreSQL'
}, async t => {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' && ((target.port === '55442' && target.pathname === '/confqual_trial') ||
        (target.port === '55439' && target.pathname === '/confqual_support_trial'));
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' &&
        target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || ci, 'Require a designated disposable database');
    const workspace = randomUUID();
    const chair = randomUUID();
    const draft = randomUUID();
    const sibling = randomUUID();
    const actors = { chair, ...Object.fromEntries(['owner', 'coauthor', 'outsider', 'recycled'].map(name => [name, randomUUID()])) };
    const factor = randomUUID();
    let server;
    t.after(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM workspace WHERE id = $1', [workspace]);
        await db.end();
    });
    await db.query('INSERT INTO workspace (id, owner_user_id, name) VALUES ($1, $2, $3)', [workspace, chair, `synthetic-${workspace}`]);
    await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [workspace, chair]);
    for (const id of [draft, sibling]) {
        await db.query(`INSERT INTO conference_draft (id, workspace_id, lead_user_id, name, year)
            VALUES ($1, $2, $3, $4, 2028)`, [id, workspace, chair, `Synthetic ${id}`]);
        for (const [track, template] of Object.entries(trackTemplates)) {
            const deadline = new Date(Date.now() + (track === 'research' ? 60 : 120) * 60 * 1000);
            await db.query(`INSERT INTO draft_track_policy (draft_id, track, version, deadline, time_zone, template)
                VALUES ($1, $2, 1, $3, 'UTC', $4)`, [id, track, deadline, template]);
        }
        await db.query(`INSERT INTO conference_publication (draft_id, workspace_id, name, year, research_version, demos_version)
            SELECT id, workspace_id, name, year, 1, 1 FROM conference_draft WHERE id = $1`, [id]);
    }
    const app = appModule.createApp({
        privilegedMfaMiddleware: auth.createPrivilegedMfaMiddleware(async () => factor, async () => factor),
        authMiddleware(req, res, next) {
            const actor = req.get('authorization')?.split(' ')[1];
            if (!actors[actor]) return res.status(401).end();
            const approved = req.get('x-unapproved') !== 'true';
            const aal2 = req.get('x-mfa') === 'true';
            req.user = { sub: actors[actor], session_id: randomUUID(), aal: aal2 ? 'aal2' : 'aal1',
                amr: aal2 ? [{ method: 'totp' }] : [], app_metadata: { confqual_access_approved: approved } };
            req.authUser = { id: actors[actor], email: `${actor === 'recycled' ? 'coauthor' : actor}@example.test`,
                email_confirmed_at: req.get('x-unverified') ? null : '2026-01-01',
                app_metadata: { confqual_access_approved: approved, confqual_approved_totp_factor_id: factor } };
            next();
        }
    });
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/conference-access/native-author`;
    const path = (track = 'research', draftId = draft) => `/${draftId}/tracks/${track}/submissions`;
    const request = (suffix, { actor = 'owner', method = 'GET', body, extra = {} } = {}) => {
        const headers = { authorization: `Bearer ${actor}`, 'x-mfa': 'true', ...extra };
        if (body && !(body instanceof FormData)) {
            headers['Content-Type'] = 'application/json';
            body = JSON.stringify(body);
        }
        const url = suffix.startsWith('/native-chair/') || suffix.startsWith('/drafts/') ? base.replace('/native-author', '') : base;
        return fetch(url + suffix, { method, headers, body });
    };
    const post = (suffix, body, actor = 'owner') => request(suffix, { method: 'POST', body, actor });
    const put = (suffix, body, actor = 'owner') => request(suffix, { method: 'PUT', body, actor });
    const metadata = { title: 'Synthetic paper', abstract: 'Synthetic abstract', coauthors: [{ name: 'Co Author', email: 'coauthor@example.test' }] };
    const submissionId = randomUUID();
    const item = `${path()}/${submissionId}`;
    const payload = { ...metadata, submissionId };
    const pdfContent = '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n';
    const pdf = `${pdfContent}xref\n0 3\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \ntrailer\n<< /Root 1 0 R /Size 3 >>\nstartxref\n${pdfContent.length}\n%%EOF\n`;
    const multipart = (data, bytes = pdf, name = 'paper.pdf', type = 'application/pdf') => {
        const form = new FormData();
        form.append('submission', JSON.stringify(data));
        form.append('file', new Blob([bytes], { type }), name);
        return form;
    };
    assert.deepEqual(await (await request('/tracks')).json(), [], 'nothing is shown before the submission link was opened');
    assert.equal((await request(`/${draft}/join`, { method: 'POST' })).status, 200);
    const tracks = await (await request('/tracks')).json();
    assert.ok(tracks.filter(row => row.draft_id === draft).every(row => row.track === 'research'));
    assert.equal((await request(path(), { extra: { 'x-unapproved': 'true' } })).status, 200);
    assert.equal((await request(path(), { extra: { 'x-unverified': 'true' } })).status, 403);
    assert.equal((await post(path('demos'), { ...metadata, submissionId: randomUUID() })).status, 409);
    assert.equal((await post(path(), payload)).status, 400);
    assert.equal((await post(path(), multipart(payload, 'not PDF'))).status, 400);
    assert.equal((await post(path(), multipart(payload, '%PDF-1.4\nspoof\n%%EOF'))).status, 400);
    assert.equal((await post(path(), multipart(payload, pdf, '../paper.pdf'))).status, 400);
    assert.equal((await post(path(), multipart(payload, pdf, 'paper.pdf', 'text/plain'))).status, 400);
    assert.equal((await post(path(), multipart(payload, 'x'.repeat(10 * 1024 * 1024 + 1)))).status, 400);
    assert.equal((await post(path(), multipart({ ...payload, policyVersion: 42 }))).status, 400);
    const createResponses = await Promise.all([post(path(), multipart(payload)), post(path(), multipart(payload))]);
    assert.deepEqual(createResponses.map(response => response.status).sort(), [200, 201]);
    const [created, repeated] = await Promise.all(createResponses.map(response => response.json()));
    assert.equal(created.id, submissionId);
    assert.equal(created.version, 1);
    assert.equal(created.policy_version, 1);
    assert.equal(created.status, 'submitted');
    assert.ok(created.file_id);
    assert.equal(created.pdf_names_author, false);
    // A name in the file properties is a warning to its author, not a refusal.
    const namedContent = pdfContent.replace('/Count 0', '/Count 0 /Author (Synthetic Person)');
    const named = await post(path(), multipart({ ...payload, submissionId: randomUUID() }, pdf.replace(pdfContent, namedContent).replace(`startxref\n${pdfContent.length}`, `startxref\n${namedContent.length}`)));
    assert.equal(named.status, 201);
    const namedPaper = await named.json();
    assert.equal(namedPaper.pdf_names_author, true);
    await db.query('DELETE FROM native_submission WHERE id = $1', [namedPaper.id]);
    assert.equal(created.receipt_id, repeated.receipt_id);
    assert.equal(created.accepted_at, repeated.accepted_at);
    assert.equal((await post(path(), multipart({ ...payload, title: 'Changed' }))).status, 409);
    assert.equal((await post(path(), multipart(payload), 'outsider')).status, 404);
    assert.deepEqual(await (await request(path(), { actor: 'outsider' })).json(), []);
    assert.equal((await request(item, { actor: 'outsider' })).status, 404);
    assert.equal((await request(`${path('research', sibling)}/${submissionId}`)).status, 404);
    assert.equal((await request(`${item}/revisions/1/file`, { actor: 'outsider' })).status, 404);
    const file = await request(`${item}/revisions/1/file`);
    assert.equal(file.status, 200);
    assert.equal(file.headers.get('content-disposition'), 'attachment; filename="submission.pdf"');
    assert.equal(file.headers.get('cache-control'), 'no-store');
    assert.equal(await file.text(), pdf);
    assert.equal((await request(item, { actor: 'coauthor' })).status, 404);
    assert.deepEqual((await (await request('/coauthor-claims', { actor: 'coauthor' })).json()).filter(row => row.draft_id === draft), [
        { submission_id: submissionId, draft_id: draft, track: 'research', name: `Synthetic ${draft}`, year: 2028 }
    ]);
    assert.equal((await post(`${item}/coauthor-claim`, undefined, 'outsider')).status, 404);
    assert.equal((await post(`${item}/coauthor-claim`, undefined, 'coauthor')).status, 204);
    assert.equal((await post(`${item}/coauthor-claim`, undefined, 'recycled')).status, 409);
    assert.equal((await request(item, { actor: 'recycled' })).status, 404);
    assert.equal((await (await request(item, { actor: 'coauthor' })).json()).access, 'coauthor');
    const chairPath = `/native-chair/${draft}/submissions`;
    const chairItem = `${chairPath}/${submissionId}`;
    const chairRequest = (suffix, actor = 'chair', options = {}) => request(suffix, {
        ...options, actor, extra: { 'x-mfa': 'true', ...options.extra }
    });
    assert.equal((await request(chairItem, { actor: 'chair', extra: { 'x-mfa': 'false' } })).status, 403);
    assert.equal((await request('/tracks', { extra: { 'x-mfa': 'false' } })).status, 403, 'authors need their authenticator too');
    assert.equal((await chairRequest(chairItem, 'outsider')).status, 404);
    const chairView = await (await chairRequest(chairItem)).json();
    assert.equal(chairView.anonymous, true);
    assert.equal(chairView.title, metadata.title);
    for (const protectedField of ['author_email', 'coauthors', 'author_id', 'request_id', 'receipt_id']) {
        assert.ok(!Object.hasOwn(chairView, protectedField));
    }
    assert.equal((await chairRequest(`${chairItem}/revisions/1/file`)).status, 200);
    assert.equal((await chairRequest(`/native-chair/${sibling}/submissions/${submissionId}`)).status, 404);
    const invitePath = `/drafts/${draft}/chair-invitations`;
    const chairInvite = await (await chairRequest(invitePath, 'chair', { method: 'POST', body: { email: 'outsider@example.test' } })).json();
    assert.ok(chairInvite.id);
    const acceptPath = `/native-chair/invitations/${chairInvite.id}/accept`;
    assert.equal((await chairRequest(acceptPath, 'owner', { method: 'POST' })).status, 404);
    assert.equal((await request(acceptPath, { actor: 'outsider', method: 'POST', extra: { 'x-mfa': 'false' } })).status, 403);
    assert.equal((await chairRequest(acceptPath, 'outsider', { method: 'POST' })).status, 204);
    assert.equal((await chairRequest(chairItem, 'outsider')).status, 200);
    assert.equal((await chairRequest(`${chairItem}/conflict`, 'chair', { method: 'POST' })).status, 204);
    assert.equal((await chairRequest(`${chairItem}/conflict`, 'chair', { method: 'POST' })).status, 204);
    assert.equal((await chairRequest(chairItem)).status, 404);
    assert.deepEqual(await (await chairRequest(chairPath)).json(), []);
    assert.equal((await chairRequest(`${chairItem}/revisions/1/file`)).status, 404);
    assert.equal((await chairRequest(chairItem, 'outsider')).status, 200);
    // Accepted coauthors retain a conflict even when their author access is later removed.
    const coauthorChair = await (await chairRequest(invitePath, 'chair', { method: 'POST', body: { email: 'coauthor@example.test' } })).json();
    assert.equal((await chairRequest(`/native-chair/invitations/${coauthorChair.id}/accept`, 'coauthor', { method: 'POST' })).status, 204);
    assert.equal((await chairRequest(chairItem, 'coauthor')).status, 404);
    assert.equal((await chairRequest(`${chairPath}/${randomUUID()}/conflict`, 'outsider', { method: 'POST' })).status, 404);
    assert.equal((await chairRequest(`${invitePath}/${chairInvite.id}`, 'chair', { method: 'DELETE' })).status, 204);
    assert.equal((await chairRequest(chairItem, 'outsider')).status, 404);
    const edit = { ...metadata, title: 'Revised synthetic paper', version: 1, requestId: randomUUID() };
    assert.equal((await put(item, { ...edit, coauthors: [] }, 'coauthor')).status, 404);
    const competingEdit = { ...edit, requestId: randomUUID(), title: 'Other edit' };
    const race = await Promise.all([put(item, edit), put(item, competingEdit)]);
    assert.deepEqual(race.map(response => response.status).sort(), [200, 409]);
    const updated = await race.find(response => response.ok).json();
    assert.equal(updated.version, 2);
    assert.equal(updated.file_id, created.file_id);
    const winningEdit = updated.request_id === edit.requestId ? edit : competingEdit;
    assert.equal((await (await put(item, winningEdit)).json()).receipt_id, updated.receipt_id);
    assert.equal((await request(`${item}/revisions/1/file`)).status, 404);
    assert.equal((await request(`${item}/revisions/2/file`, { actor: 'coauthor' })).status, 200);
    const currentAsCoauthor = await (await request(item, { actor: 'coauthor' })).json();
    assert.equal(currentAsCoauthor.revisions.length, 1);
    const newFile = await put(item, multipart({ ...metadata, version: 2, requestId: randomUUID(), coauthors: [] }, `${pdf}\n`));
    assert.equal(newFile.status, 200);
    const revised = await newFile.json();
    assert.notEqual(revised.file_id, created.file_id);
    assert.equal((await request(item, { actor: 'coauthor' })).status, 404);
    assert.equal((await chairRequest(chairItem, 'coauthor')).status, 404);
    const history = await (await request(item)).json();
    assert.deepEqual(history.revisions.map(row => row.version), [3, 2, 1]);
    assert.equal(history.revisions[2].receipt_id, created.receipt_id);
    const withdraw = { version: 3, requestId: randomUUID() };
    const withdrawn = await (await post(`${item}/withdraw`, withdraw)).json();
    assert.equal(withdrawn.status, 'withdrawn');
    assert.equal((await (await post(`${item}/withdraw`, withdraw)).json()).receipt_id, withdrawn.receipt_id);
    assert.equal((await request(`${item}/revisions/3/file`)).status, 404);
    assert.equal((await put(item, { ...metadata, version: 4, requestId: randomUUID() })).status, 409);
    await db.query(`INSERT INTO native_author_invitation (draft_id, email, invited_by, expires_at, status, accepted_by, resolved_at)
        VALUES ($1, 'owner@example.test', $2, now() + INTERVAL '1 hour', 'accepted', $3, now())`, [draft, chair, actors.owner]);
    const demoId = randomUUID();
    const demoPayload = { ...metadata, submissionId: demoId };
    const demo = await post(path('demos'), demoPayload);
    assert.equal(demo.status, 201);
    const demoReceipt = await demo.json();
    assert.equal(demoReceipt.file_id, null);
    await db.query("UPDATE native_author_invitation SET status = 'revoked' WHERE draft_id = $1", [draft]);
    assert.equal((await put(`${path('demos')}/${demoId}`, { ...metadata, version: 1, requestId: randomUUID() })).status, 409);
    assert.equal((await (await post(path('demos'), demoPayload)).json()).receipt_id, demoReceipt.receipt_id);
    const activeId = randomUUID();
    assert.equal((await post(path(), multipart({ ...payload, submissionId: activeId, coauthors: [] }))).status, 201);
    await db.query("UPDATE draft_track_policy SET deadline = clock_timestamp() - INTERVAL '1 second' WHERE draft_id = $1", [draft]);
    assert.equal((await post(path(), multipart({ ...payload, submissionId: randomUUID() }))).status, 409);
    assert.equal((await put(`${path()}/${activeId}`, { ...metadata, requestId: randomUUID(), version: 1 })).status, 409);
    assert.equal((await post(`${path()}/${activeId}/withdraw`, { requestId: randomUUID(), version: 1 })).status, 409);
    assert.equal((await (await post(path(), multipart(payload))).json()).receipt_id, created.receipt_id);
    const { rows } = await db.query(`SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relname IN ('native_submission', 'native_submission_file', 'native_submission_revision', 'native_submission_coauthor',
            'native_submission_conflict', 'native_chair_invitation')`);
    assert.equal(rows.length, 6);
    assert.ok(rows.every(row => row.relrowsecurity && row.relforcerowsecurity));
    const { rows: grants } = await db.query(`SELECT r.rolname, c.relname FROM pg_roles r CROSS JOIN pg_class c
        WHERE r.rolname IN ('confqual_app', 'anon', 'authenticated', 'service_role') AND c.relname = ANY($1::text[])
        AND (has_any_column_privilege(r.oid, c.oid, 'SELECT, INSERT, UPDATE') OR has_table_privilege(r.oid, c.oid, 'DELETE'))`,
    [rows.map(row => row.relname)]);
    assert.deepEqual(grants, []);
});
