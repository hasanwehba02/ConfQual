import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ExcelJS from 'exceljs';
import appModule from '../app.js';
import db from '../config/database.js';
import auth from '../middleware/auth.js';
import warnings from '../utils/authorWarning.js';
import { importedEditionWorkbook } from './importedEditionWorkbook.mjs';
import { startImportedConference } from './importedConflictFixture.mjs';

const { authorSheetState, authorWarning } = warnings;
const skip = process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires a disposable migrated PostgreSQL database';
const advice = ' Export your conference again with the Authors sheet and import that file, after deleting this edition if it is already imported, or check conflicts yourself before assigning reviewers.';
const text = {
    missing: `This import has no author list, because the workbook had no Authors sheet, so author conflicts could not be checked for 4 papers.${advice}`,
    empty: `This import has no author list, because the Authors sheet was empty, so author conflicts could not be checked for 4 papers.${advice}`,
    older: `This import has no author list, so author conflicts could not be checked for 4 papers.${advice}`,
    some: `1 of 4 papers in this import has no authors listed, so author conflicts could not be checked for it.${advice}`
};

test('the wording tells a missing sheet, an empty sheet and a gap apart', () => {
    assert.equal(authorWarning({ papers: 0, total: 4 }), null);
    assert.equal(authorWarning({ papers: 4, total: 4, sheet: authorSheetState(null) }), text.missing);
    assert.equal(authorWarning({ papers: 4, total: 4, sheet: authorSheetState({ rows: 7, skipped: { blankRow: 7 } }) }), text.empty);
    assert.equal(authorWarning({ papers: 4, total: 4, sheet: authorSheetState({ rows: 7, skipped: { blankRow: 2 } }) }), text.older);
    assert.equal(authorWarning({ papers: 4, total: 4, sheet: authorSheetState(undefined) }), text.older);
    assert.equal(authorWarning({ papers: 1, total: 4, sheet: 'missing' }), text.some);
    assert.match(authorWarning({ papers: 2, total: 4 }), /^2 of 4 papers in this import have no authors listed, .* for them\./);
});

test('the warning regions can be reached by keyboard, name themselves and have no close button', () => {
    const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
    for (const id of ['author-warning', 'shared-author-warning']) {
        const [region] = html.match(new RegExp(`<section id="${id}"[\\s\\S]*?</section>`));
        assert.match(region, /role="region" aria-label="Author conflicts not checked" tabindex="0" hidden/);
        assert.match(region, /Warning: author conflicts not checked/);
        assert.doesNotMatch(region, /<button/);
    }
    const paragraph = {};
    const element = { hidden: true, querySelector: () => paragraph };
    const context = { document: { getElementById: () => element } };
    vm.runInNewContext(fs.readFileSync(new URL('../public/js/a11y.js', import.meta.url), 'utf8').replaceAll('export function ', 'function ') +
        '\nglobalThis.showAuthorWarning = showAuthorWarning;', context);
    context.showAuthorWarning('author-warning', text.some);
    assert.deepEqual([element.hidden, paragraph.textContent], [false, text.some]);
    context.showAuthorWarning('author-warning', null);
    assert.deepEqual([element.hidden, paragraph.textContent], [true, '']);
});

test('the import report adds the warning in words', () => {
    const context = { document: { createElement: () => ({}) } };
    vm.runInNewContext(fs.readFileSync(new URL('../public/js/uploadView.js', import.meta.url), 'utf8')
        .replace(/^import .*;\n/gm, '').replaceAll('export function ', 'function ') + '\nglobalThis.showImportReport = showImportReport;', context);
    const report = authorWarning => {
        const element = { added: [], append(node) { this.added.push(node.textContent); } };
        context.showImportReport(element, { reconciliation: { authorWarning } });
        return element.added;
    };
    assert.deepEqual(report(text.empty), [` Warning: ${text.empty}`]);
    assert.deepEqual(report(null), []);
});

test('an imported edition without authors warns until the authors are there', { skip }, async t => {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' && target.port === '55439' && target.pathname === '/confqual_support_trial';
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' && target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || ci, 'Author warning tests require the designated disposable database');

    const workspaceId = randomUUID();
    const draftId = randomUUID();
    const factorId = randomUUID();
    const people = { admin: randomUUID(), viewer: randomUUID(), guest: randomUUID() };
    let server;
    t.after(async () => {
        if (server) await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM workspace WHERE id = $1', [workspaceId]);
    });
    await db.query("INSERT INTO workspace (id, owner_user_id, name) VALUES ($1, $2, 'Author warning test')", [workspaceId, people.admin]);
    await db.query("INSERT INTO workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'viewer')", [workspaceId, people.admin, people.viewer]);
    const scoped = callback => db.withWorkspace(workspaceId, callback);
    const { rows: [{ id: conferenceId }] } = await scoped(() => db.query("INSERT INTO conference_series (name) VALUES ('Author warning') RETURNING id"));
    await db.query(`INSERT INTO conference_member (workspace_id, conference_id, user_id, role)
        VALUES ($1, $2, $3, 'lead_chair'), ($1, $2, $4, 'viewer')`, [workspaceId, conferenceId, people.admin, people.guest]);
    await db.query("INSERT INTO conference_draft (id, workspace_id, lead_user_id, name, year) VALUES ($1, $2, $3, 'Author warning', 2027)", [draftId, workspaceId, people.admin]);

    const app = appModule.createApp({
        privilegedMfaMiddleware: auth.createPrivilegedMfaMiddleware(async () => factorId, async () => null),
        authMiddleware(req, _res, next) {
            const name = req.get('x-test-person');
            const app_metadata = { confqual_access_approved: true, confqual_approved_totp_factor_id: factorId };
            req.user = { sub: people[name], session_id: randomUUID(), aal: 'aal2', amr: [{ method: 'totp' }], app_metadata };
            req.authUser = { id: people[name], email: `${name}@example.test`, email_confirmed_at: '2026-12-01T00:00:00Z', app_metadata };
            next();
        }
    });
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const call = async (person, path, form) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { method: form ? 'POST' : 'GET', body: form, headers: { 'x-test-person': person } });
        const body = await response.json();
        assert.ok(response.ok, `${path} ${response.status} ${JSON.stringify(body)}`);
        return body;
    };
    const base = `/conference-access/${conferenceId}`;
    async function importEdition(year, change = () => {}, options) {
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(await importedEditionWorkbook(options));
        change(workbook);
        const file = new Blob([await workbook.xlsx.writeBuffer()], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
        const form = fields => {
            const data = new FormData();
            data.append('excelFile', file, 'synthetic.xlsx');
            for (const [key, value] of Object.entries(fields)) data.append(key, value);
            return data;
        };
        const preview = await call('admin', `${base}/preview-import`, form({}));
        assert.equal(preview.canImport, true);
        let run = await call('admin', `${base}/process-conference`, form({ mapping: JSON.stringify(preview.mapping), conferenceYear: String(year) }));
        const { pollUrl } = run;
        do {
            await new Promise(resolve => setTimeout(resolve, 25));
            run = await call('admin', pollUrl.replace(/^\/api/, ''));
        } while (['queued', 'running'].includes(run.status));
        assert.equal(run.status, 'done', run.error);
        return { id: run.editionId, preview: preview.authorWarning, report: run.reconciliation.authorWarning };
    }
    const dashboard = (id, person = 'admin') => call(person, `/analytics/dashboard?conferenceId=${id}`);
    const shared = (id, person) => call(person, `${base}/editions/${id}`);
    const conflictAlert = alerts => alerts.find(alert => alert.customTitle === 'Papers Without Authors');
    async function check(id, message, papers) {
        for (const person of ['admin', 'viewer']) {
            const data = await dashboard(id, person);
            assert.equal(data.authorWarning, message, person);
            const alert = conflictAlert(data.alerts);
            assert.equal(alert?.message ?? null, message);
            if (message) assert.deepEqual(alert.affectedIds.map(Number), papers);
            const { deductions } = data.systemAnalytics.scorecard.integrity;
            assert.equal(deductions.some(item => item.text === `Not included in this score: ${message}`), Boolean(message));
        }
        for (const person of ['admin', 'guest']) assert.equal((await shared(id, person)).author_warning ?? null, message, person);
        assert.equal(conflictAlert((await call('admin', `${base}/editions/${id}/action-center`)).alerts)?.message ?? null, message);
    }

    const removeSheet = workbook => workbook.removeWorksheet('Authors');
    let empty;
    await t.test('an empty Authors sheet', async () => {
        empty = await importEdition(2027, undefined, { blankAuthorRows: 6 });
        assert.deepEqual([empty.preview, empty.report], [text.empty, text.empty]);
        await check(empty.id, text.empty, [1, 2, 3, 4]);
        const readiness = await call('admin', `/conference-access/drafts/${draftId}/import-readiness/${empty.id}`);
        assert.equal(readiness.authorWarning, text.empty);
        assert.equal(readiness.withheld, 4, 'the existing hold on these papers is unchanged');
    });
    await t.test('resolving the alert does not remove the dashboard warning', async () => {
        const { actionItem } = conflictAlert((await dashboard(empty.id)).alerts);
        await scoped(() => db.query("UPDATE alert_occurrence SET status = 'resolved' WHERE id = $1", [actionItem.id]));
        assert.equal((await dashboard(empty.id)).authorWarning, text.empty);
    });
    await t.test('no Authors sheet', async () => {
        const edition = await importEdition(2028, removeSheet);
        assert.deepEqual([edition.preview, edition.report], [text.missing, text.missing]);
        await check(edition.id, text.missing, [1, 2, 3, 4]);
    });
    await t.test('some papers without authors', async () => {
        const edition = await importEdition(2029, workbook => workbook.getWorksheet('Authors').spliceRows(5, 1));
        assert.deepEqual([edition.preview, edition.report], [text.some, text.some]);
        await check(edition.id, text.some, [4]);
    });
    await t.test('complete authors give no warning', async () => {
        const edition = await importEdition(2030);
        assert.deepEqual([edition.preview, edition.report], [null, null]);
        await check(edition.id, null);
    });
    await t.test('an edition imported before reports were kept', async () => {
        const { rows: [older] } = await scoped(() => db.query('INSERT INTO edition (conference_id, year) VALUES ($1, 2020) RETURNING id', [conferenceId]));
        await scoped(() => db.query(`INSERT INTO paper (edition_id, external_submission_id, title, conflicts_complete)
            SELECT $1, n, 'Older paper ' || n, NULL FROM generate_series(1, 4) n`, [older.id]));
        await check(older.id, text.older, [1, 2, 3, 4]);
    });
    await t.test('the warning ends when the authors are there', async () => {
        await scoped(async () => {
            const { rows: [person] } = await db.query('SELECT id FROM participant WHERE edition_id = $1 LIMIT 1', [empty.id]);
            await db.query('INSERT INTO paper_author_new (paper_id, participant_id) SELECT id, $2 FROM paper WHERE edition_id = $1', [empty.id, person.id]);
        });
        assert.equal((await shared(empty.id, 'guest')).author_warning, undefined);
        assert.equal(conflictAlert(await call('viewer', `/analytics/alerts?conferenceId=${empty.id}`)), undefined);
    });
});

test('chairs see that a continued paper has no author list', { skip }, async t => {
    const { db: database, addPaper, importPaper, link, assign, counts } = await startImportedConference(t);
    const paper = await addPaper('CONTINUED-TITLE');
    const source = await importPaper('Imported source');
    await link(source, paper);
    assert.equal((await assign(paper, 'reviewer')).status, 201);
    assert.equal(await counts(), null);
    await database.query('DELETE FROM paper_author_new WHERE paper_id = $1', [source]);
    assert.deepEqual(await counts(), { track: 'research', blocked: 1, on_hold: 0, without_authors: 1 });
    const refused = await assign(paper, 'outsider');
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /the import has no author list for it/);
    assert.doesNotMatch(refused.text, /CONTINUED-TITLE|example\.test/);
});
