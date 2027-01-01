import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import appModule from '../app.js';
import db from '../config/database.js';
import auth from '../middleware/auth.js';
import editionRepository from '../repositories/editionRepository.js';
import { customFields, importedEditionWorkbook } from './importedEditionWorkbook.mjs';

const { createPrivilegedMfaMiddleware } = auth;

async function exportCsv({ fields, papers }) {
    const cell = textContent => ({ textContent: textContent ?? '', querySelector: () => null });
    let csv;
    const body = {
        querySelectorAll: () => papers.map(paper => ({
            querySelectorAll: () => [paper.submission_id, paper.title, ...paper.values].map(cell)
        })),
        closest: () => ({ querySelectorAll: () => ['Submission', 'Title', ...fields].map(cell) })
    };
    const context = {
        window: {}, Blob, URL: { createObjectURL(blob) { csv = blob; return 'blob:test'; } },
        document: {
            getElementById: () => body, createElement: () => ({ setAttribute() {}, click() {} }),
            body: { appendChild() {}, removeChild() {} }
        }
    };
    vm.runInNewContext(fs.readFileSync(new URL('../public/js/csvExport.js', import.meta.url), 'utf8'), context);
    context.window.exportTableToCSV('shared-papers-body', 'papers.csv');
    return csv.text();
}

test('Imported edition acceptance: a chair imports and manages an edition that a viewer can only read', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires a disposable migrated PostgreSQL database'
}, async (t) => {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' && target.port === '55439' && target.pathname === '/confqual_support_trial';
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' &&
        target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || ci, 'Imported edition acceptance requires the designated disposable database');

    const workspaceId = randomUUID();
    const factorId = randomUUID();
    const people = Object.fromEntries(['lead', 'chair', 'viewer', 'stranger'].map(name => [name, { id: randomUUID(), session: randomUUID() }]));
    let server;
    t.after(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM workspace WHERE id = $1', [workspaceId]);
        await db.end();
    });
    await db.query('INSERT INTO workspace (id, owner_user_id, name) VALUES ($1, $2, $3)',
        [workspaceId, people.lead.id, 'Imported edition acceptance']);
    await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')",
        [workspaceId, people.lead.id]);
    const name = `Imported edition acceptance ${randomUUID()}`;
    const { id: conferenceId } = await db.withWorkspace(workspaceId, async () => (await db.query(
        'INSERT INTO conference_series (name) VALUES ($1) RETURNING id', [name])).rows[0]);
    // The chair and the viewer hold conference grants only. Neither belongs to the workspace.
    await db.query(`INSERT INTO conference_member (workspace_id, conference_id, user_id, role)
        VALUES ($1, $2, $3, 'lead_chair'), ($1, $2, $4, 'chair'), ($1, $2, $5, 'viewer')`,
    [workspaceId, conferenceId, people.lead.id, people.chair.id, people.viewer.id]);

    const app = appModule.createApp({
        privilegedMfaMiddleware: createPrivilegedMfaMiddleware(async () => factorId, async () => null),
        authMiddleware(req, res, next) {
            const person = people[req.get('x-test-person')];
            if (!person) return res.status(401).json({ error: 'Authentication required' });
            const aal2 = req.get('x-test-aal') !== 'aal1';
            req.user = {
                sub: person.id, session_id: person.session, aal: aal2 ? 'aal2' : 'aal1',
                amr: aal2 ? [{ method: 'totp' }] : [], app_metadata: { confqual_access_approved: true }
            };
            req.authUser = {
                id: person.id, email: `${req.get('x-test-person')}@example.test`, email_confirmed_at: '2026-12-01T00:00:00Z',
                app_metadata: { confqual_access_approved: true, confqual_approved_totp_factor_id: factorId }
            };
            next();
        }
    });
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const base = `/api/conference-access/${conferenceId}`;
    const call = async (person, path, { method = 'GET', json, form, headers = {} } = {}) => {
        const response = await fetch(origin + path, {
            method, body: form ?? (json && JSON.stringify(json)),
            headers: { 'x-test-person': person, ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers }
        });
        return { status: response.status, body: await response.json().catch(() => null) };
    };
    const upload = (buffer, fields = {}) => {
        const form = new FormData();
        form.append('excelFile', new Blob([buffer], {
            type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        }), 'synthetic-edition.xlsx');
        for (const [key, value] of Object.entries(fields)) form.append(key, value);
        return form;
    };
    const importAs = async (person, buffer, year) => {
        const preview = await call(person, `${base}/preview-import`, {
            method: 'POST', form: upload(buffer, { mapping: JSON.stringify({ customFields }) })
        });
        assert.equal(preview.status, 200, JSON.stringify(preview.body));
        assert.equal(preview.body.canImport, true);
        const confirmed = await call(person, `${base}/process-conference`, {
            method: 'POST', form: upload(buffer, { mapping: JSON.stringify(preview.body.mapping), conferenceYear: String(year) })
        });
        assert.equal(confirmed.status, 202, JSON.stringify(confirmed.body));
        for (let attempt = 0; attempt < 200; attempt++) {
            const { body } = await call(person, confirmed.body.pollUrl);
            if (!['queued', 'running'].includes(body.status)) return { preview: preview.body, run: body };
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        throw new Error('Timed out waiting for the import');
    };

    const workbook = await importedEditionWorkbook();
    let editionId;

    await t.test('people without a chair grant cannot preview, confirm or read imports', async () => {
        for (const [person, status] of [['viewer', 403], ['stranger', 404]]) {
            for (const path of ['preview-import', 'process-conference']) {
                assert.equal((await call(person, `${base}/${path}`, { method: 'POST', form: upload(workbook) })).status, status, `${person} ${path}`);
            }
            assert.equal((await call(person, `${base}/import-status`)).status, status);
        }
        assert.equal((await call('chair', `${base}/preview-import`, {
            method: 'POST', form: upload(workbook), headers: { 'x-test-aal': 'aal1' }
        })).status, 403, 'a chair still needs MFA');
        // A conference grant does not open the workspace-wide routes.
        for (const person of ['chair', 'viewer']) {
            assert.equal((await call(person, '/api/analytics/import-status')).status, 403);
        }
    });

    await t.test('the chair imports, and every count reconciles with the database', async () => {
        const { preview, run } = await importAs('chair', workbook, 2027);
        assert.deepEqual(preview.sheets.map(sheet => [sheet.key, sheet.rows.ready, sheet.rows.excluded]),
            [['submissions', 5, 0], ['authors', 5, 0]]);
        assert.equal(run.status, 'done', run.error);
        editionId = run.editionId;

        const { body: history } = await call('chair', `${base}/import-status`);
        assert.equal(history.runs.length, 1);
        const { reconciliation } = history.runs[0];
        const { rows: [stored] } = await db.withWorkspace(workspaceId, () => db.query(`
            SELECT (SELECT count(*)::int FROM paper WHERE edition_id = $1) AS papers,
                   (SELECT count(*)::int FROM participant WHERE edition_id = $1) AS participants,
                   count(*)::int AS reviews,
                   (count(*) FILTER (WHERE NOT r.is_superseded AND NOT p.is_deleted))::int AS current,
                   (count(*) FILTER (WHERE r.is_superseded))::int AS superseded
            FROM review r JOIN paper p ON p.id = r.paper_id WHERE p.edition_id = $1`, [editionId]));
        assert.deepEqual(stored, { papers: 5, participants: 7, reviews: 9, current: 6, superseded: 2 });
        for (const key of ['papers', 'participants', 'reviews']) assert.equal(reconciliation.totals[key], stored[key], key);
        assert.deepEqual(reconciliation.reviews, { current: 6, superseded: 2, onDeletedPapers: 1 });
        assert.equal(reconciliation.deletedPapers, 1);

        // The same edition in Shared conferences and in Compare.
        for (const person of ['chair', 'viewer']) {
            const { body } = await call(person, `${base}/editions/${editionId}`);
            assert.equal(body.total_reviews, reconciliation.reviews.current);
            assert.equal(body.total_papers, reconciliation.totals.papers - reconciliation.deletedPapers);
        }
        const [compared] = await db.withWorkspace(workspaceId, () => editionRepository.getComparisonMetrics());
        assert.equal(Number(compared.total_reviews), reconciliation.reviews.current);
        assert.equal(Number(compared.total_papers), 4);
        const { rows: [actor] } = await db.query('SELECT actor_user_id FROM import_run WHERE id = $1', [run.id]);
        assert.equal(actor.actor_user_id, people.chair.id);
    });

    await t.test('rows that were not imported are reported per sheet, without blank padding', async () => {
        const { body: { runs: [{ reconciliation }] } } = await call('chair', `${base}/import-status`);
        assert.deepEqual(reconciliation.sheets, {
            programCommittee: { rows: 3, stored: 3, skipped: 0 },
            assignments: { rows: 9, stored: 7, skipped: 1 },
            conflicts: { rows: 1, stored: 1, skipped: 0 },
            reviews: { rows: 9, stored: 7, skipped: 2 },
            supersededReviews: { rows: 3, stored: 2, skipped: 1 },
            comments: { rows: 2, stored: 1, skipped: 1 }
        });
    });

    await t.test('a repeated upload reuses the report and stores nothing twice', async () => {
        const { run } = await importAs('chair', workbook, 2027);
        assert.equal(run.editionId, editionId);
        assert.equal((await call('chair', `${base}/import-status`)).body.runs.length, 1);
        assert.equal((await call('viewer', `${base}/editions/${editionId}`)).body.total_reviews, 6);
    });

    await t.test('a chairs-only field reaches the chair and never the viewer, in the API and in CSV', async () => {
        const chair = await call('chair', `${base}/editions/${editionId}/papers`);
        const viewer = await call('viewer', `${base}/editions/${editionId}/papers`);
        assert.deepEqual(chair.body.fields, ['Chair note', 'Session']);
        assert.deepEqual(viewer.body.fields, ['Session']);
        assert.equal(chair.body.papers.length, 4);
        assert.ok(!JSON.stringify(viewer.body).match(/Chair note|HYPERLINK|Check scope/));
        assert.equal(await exportCsv(chair.body), '\uFEFF"Submission","Title","Chair note","Session"\r\n'.slice(1) +
            `"1","Synthetic paper one","'=HYPERLINK(""https://example.test"")","Morning"\r\n` +
            `"2","Synthetic paper two","Check scope","'+Afternoon"\r\n` +
            '"3","Synthetic paper three","","Morning"\r\n"4","Synthetic paper four","",""\r\n');
        assert.equal(await exportCsv(viewer.body), '"Submission","Title","Session"\r\n"1","Synthetic paper one","Morning"\r\n' +
            `"2","Synthetic paper two","'+Afternoon"\r\n"3","Synthetic paper three","Morning"\r\n"4","Synthetic paper four",""\r\n`);
    });

    await t.test('the chair resolves and reopens an alert, both events are kept, and the viewer is refused', async () => {
        const queue = `${base}/editions/${editionId}/action-center`;
        const { status, body } = await call('chair', queue);
        assert.equal(status, 200);
        const alert = body.alerts.find(item => item.category === 'INTEGRITY');
        assert.ok(alert, 'the imported conflict on an assigned paper raises an alert');
        const item = `${queue}/${alert.actionItem.id}`;
        const act = (person, action) => call(person, item, { method: 'PATCH', json: { action } });
        assert.equal((await act('chair', 'resolve')).body.status, 'resolved');
        assert.equal((await call('viewer', queue)).status, 403);
        assert.equal((await call('viewer', `${item}/history`)).status, 403);
        for (const action of ['assign', 'resolve', 'reopen']) assert.equal((await act('viewer', action)).status, 403, action);
        assert.equal((await act('stranger', 'reopen')).status, 404);
        assert.equal((await act('chair', 'reopen')).status, 200);
        const { body: history } = await call('chair', `${item}/history`);
        assert.deepEqual(history.events.map(event => event.type), ['detected', 'resolved', 'reopened']);
        assert.deepEqual(history.events.slice(1).map(event => event.actorUserId), [people.chair.id, people.chair.id]);
    });

    await t.test('formatted empty author rows are counted apart from author data', async () => {
        const { run } = await importAs('chair', await importedEditionWorkbook({ blankAuthorRows: 4 }), 2028);
        assert.equal(run.status, 'done', run.error);
        assert.equal(run.authorSummary.rows, 4);
        assert.equal(run.authorSummary.skipped.blankRow, 4);
        assert.equal(run.authorSummary.linksAdded, 0);
    });

    await t.test('a failed import names the sheet, leaves nothing behind and can be retried', async () => {
        const editions = async () => (await call('viewer', `${base}/editions`)).body.map(item => item.year);
        const before = await editions();
        for (let attempt = 0; attempt < 2; attempt++) {
            const { run } = await importAs('chair', await importedEditionWorkbook({ firstScore: 99999 }), 2029);
            assert.equal(run.status, 'error');
            assert.match(run.error, /Reviews sheet.*numbers and dates/);
            assert.deepEqual(await editions(), before);
        }
        const { run } = await importAs('chair', workbook, 2029);
        assert.equal(run.status, 'done', run.error);
        assert.equal(run.reconciliation.totals.reviews, 9);
        assert.deepEqual(await editions(), [2029, ...before]);
        for (const [person, status] of [['viewer', 403], ['stranger', 404], ['chair', 400]]) {
            assert.equal((await call(person, `${base}/import-status/${run.id}`, { method: 'DELETE' })).status, status, person);
        }
    });
});
