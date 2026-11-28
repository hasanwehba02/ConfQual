import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import appModule from '../app.js';
import db from '../config/database.js';

const workspaceId = randomUUID();
let server;
let baseUrl;

function disposableDatabaseGuard() {
    const target = new URL(process.env.DATABASE_URL);
    const local = target.hostname === '127.0.0.1' && target.port === '55439' && target.pathname === '/confqual_support_trial';
    const ci = process.env.GITHUB_ACTIONS === 'true' && target.hostname === 'localhost' && target.port === '5432' && target.pathname === '/confqual_test';
    assert.ok(local || ci, 'Import preview integration tests require the designated disposable database');
}

async function remappedWorkbook(unusedHeader = 'Unused', firstTitle = 'Mapped paper one') {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Submissions').addRows([
        ['Manuscript heading', unusedHeader, 'Paper reference'],
        [firstTitle, null, 701],
        ['Mapped paper two', null, 702],
        ['Duplicate paper', null, 701]
    ]);
    workbook.addWorksheet('Authors').addRows([
        ['First name', 'Researcher reference', 'Last name', 'Email', 'Paper reference'],
        ['Ada', 91, 'Lovelace', 'ada@example.test', 701],
        ['Grace', 92, 'Hopper', 'grace@example.test', 701],
        ['Edsger', 93, 'Dijkstra', 'edsger@example.test', 702],
        ['Unlinked', 94, 'Author', 'unlinked@example.test', 999]
    ]);
    workbook.addWorksheet('Notes').addRows([['Ignored'], ['Not imported']]);
    return workbook.xlsx.writeBuffer();
}

function uploadForm(buffer, mapping) {
    const form = new FormData();
    form.append('excelFile', new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    }), 'remapped.xlsx');
    if (mapping !== undefined) form.append('mapping', JSON.stringify(mapping));
    return form;
}

const mapping = {
    submissions: { submissionId: 3, title: 1 },
    authors: { submissionId: 5, personId: 2 }
};

async function countImportRows() {
    return db.withWorkspace(workspaceId, async () => {
        const result = await db.query(`
            SELECT
                (SELECT count(*)::int FROM edition) AS editions,
                (SELECT count(*)::int FROM paper) AS papers,
                (SELECT count(*)::int FROM paper_author_new) AS author_links
        `);
        return result.rows[0];
    });
}

async function waitForImport(importId) {
    for (let attempt = 0; attempt < 50; attempt++) {
        const response = await fetch(`${baseUrl}/api/analytics/import-status/${importId}`);
        assert.equal(response.status, 200);
        const status = await response.json();
        if (status.status !== 'running') return status;
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Timed out waiting for asynchronous import');
}

test('import preview maps non-standard ID columns before an asynchronous import', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires a disposable migrated test database'
}, async (t) => {
    disposableDatabaseGuard();
    const otherWorkspaceId = randomUUID();
    await db.query('INSERT INTO workspace (id, name) VALUES ($1, $2)', [workspaceId, 'Synthetic import preview test']);
    await db.query('INSERT INTO workspace (id, name) VALUES ($1, $2)', [otherWorkspaceId, 'Other mapping test workspace']);

    const app = appModule.createApp({
        privilegedMfaMiddleware(_req, _res, next) { next(); },
        authMiddleware(req, _res, next) {
            req.user = { sub: 'preview-test-user', aal: 'aal2', amr: [{ method: 'totp' }], app_metadata: { confqual_access_approved: true } };
            req.authUser = { id: req.user.sub, app_metadata: { confqual_access_approved: true } };
            next();
        },
        workspaceMiddleware(req, _res, next) {
            req.workspaceId = req.get('x-test-workspace') === 'other' ? otherWorkspaceId : workspaceId;
            req.workspaceRole = req.get('x-test-role') || 'admin';
            db.withWorkspace(req.workspaceId, () => next());
        }
    });
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    const workbook = await remappedWorkbook();

    try {
        await t.test('chairs can save and reuse mappings only in their workspace and on matching layouts', async () => {
            const name = 'Custom conference layout';
            const chair = { 'x-test-role': 'chair' };
            const save = (headers) => {
                const body = uploadForm(workbook, mapping);
                body.append('name', name);
                return fetch(`${baseUrl}/api/analytics/import-mappings`, { method: 'POST', headers, body });
            };
            const preview = (buffer, headers, savedName) => {
                const body = uploadForm(buffer);
                if (savedName) body.append('savedMappingName', savedName);
                return fetch(`${baseUrl}/api/analytics/preview-import`, { method: 'POST', headers, body });
            };

            assert.equal((await save({ 'x-test-role': 'viewer' })).status, 403);
            const saved = await save(chair);
            assert.equal(saved.status, 201);
            assert.deepEqual(await saved.json(), { name });
            assert.equal((await save(chair)).status, 400);

            const laterWorkbook = await remappedWorkbook('Unused', 'Different paper');
            const applied = await preview(laterWorkbook, chair, name);
            assert.equal(applied.status, 200);
            const result = await applied.json();
            assert.equal(result.canImport, true);
            assert.deepEqual(result.mapping, mapping);
            assert.deepEqual(result.savedMappings, [name]);
            assert.equal(result.sheets[0].columns[0].samples[0], 'Different paper');

            const stale = await preview(await remappedWorkbook('Renamed'), chair, name);
            assert.equal(stale.status, 400);
            assert.match((await stale.json()).error, /no longer matches/);
            const otherChair = { ...chair, 'x-test-workspace': 'other' };
            assert.equal((await preview(workbook, otherChair, name)).status, 404);
            const otherPreview = await preview(workbook, otherChair);
            assert.deepEqual((await otherPreview.json()).savedMappings, []);
            assert.deepEqual(await countImportRows(), { editions: 0, papers: 0, author_links: 0 });
        });

        await t.test('preview is authorization-protected and never creates conference rows', async () => {
            const forbidden = await fetch(`${baseUrl}/api/analytics/preview-import`, {
                method: 'POST', headers: { 'x-test-role': 'viewer' }, body: uploadForm(workbook)
            });
            assert.equal(forbidden.status, 403);

            const response = await fetch(`${baseUrl}/api/analytics/preview-import`, {
                method: 'POST', body: uploadForm(workbook)
            });
            assert.equal(response.status, 200);
            const preview = await response.json();
            assert.equal(preview.canImport, false);
            assert.deepEqual(preview.mapping, {
                submissions: { submissionId: null, title: null },
                authors: { submissionId: null, personId: null }
            });
            assert.deepEqual(preview.otherSheets, ['Notes']);
            assert.deepEqual(await countImportRows(), { editions: 0, papers: 0, author_links: 0 });
        });

        await t.test('explicit mapping previews the available columns and enables import', async () => {
            const response = await fetch(`${baseUrl}/api/analytics/preview-import`, {
                method: 'POST', body: uploadForm(workbook, mapping)
            });
            assert.equal(response.status, 200);
            const preview = await response.json();
            assert.equal(preview.canImport, true);
            assert.deepEqual(preview.mapping, mapping);
            assert.deepEqual(preview.sheets.map(({ key, name, rows }) => ({ key, name, rows })), [
                { key: 'submissions', name: 'Submissions', rows: { ready: 2, excluded: 1 } },
                { key: 'authors', name: 'Authors', rows: { ready: 3, excluded: 1 } }
            ]);
            assert.deepEqual(preview.sheets.map(sheet => sheet.excludedRows), [
                [{ row: 4, reason: 'Duplicate submission number' }],
                [{ row: 5, reason: 'Submission is not in this import' }]
            ]);
            for (const sheet of preview.sheets) {
                assert.ok(sheet.columns.every(column => Number.isInteger(column.index) && typeof column.label === 'string' && Array.isArray(column.samples)));
                assert.ok(sheet.fields.every(field => typeof field.key === 'string' && typeof field.label === 'string' && typeof field.required === 'boolean'));
                assert.deepEqual(sheet.issues, []);
            }
            assert.deepEqual(await countImportRows(), { editions: 0, papers: 0, author_links: 0 });
        });

        await t.test('duplicate headers need an explicit column choice', async () => {
            const duplicateHeaders = new ExcelJS.Workbook();
            duplicateHeaders.addWorksheet('Submissions').addRows([
                ['ID', 'Title', 'Title'], [701, 'First title', 'Second title']
            ]);
            const response = await fetch(`${baseUrl}/api/analytics/preview-import`, {
                method: 'POST', body: uploadForm(await duplicateHeaders.xlsx.writeBuffer())
            });
            assert.equal(response.status, 200);
            const preview = await response.json();
            assert.equal(preview.canImport, false);
            assert.deepEqual(preview.mapping.submissions, { submissionId: 1, title: null });
            assert.match(preview.sheets[0].issues.join(' '), /Choose a column for title/);
        });

        await t.test('invalid or reused mappings cannot be confirmed or write data', async () => {
            for (const invalidMapping of [
                { ...mapping, submissions: { submissionId: 99, title: 2 } },
                { ...mapping, authors: { submissionId: 1, personId: 1 } }
            ]) {
                const preview = await fetch(`${baseUrl}/api/analytics/preview-import`, {
                    method: 'POST', body: uploadForm(workbook, invalidMapping)
                });
                assert.equal(preview.status, 200);
                assert.equal((await preview.json()).canImport, false);

                const form = uploadForm(workbook, invalidMapping);
                form.append('conferenceName', 'Invalid mapped conference');
                form.append('conferenceYear', '2026');
                const confirmation = await fetch(`${baseUrl}/api/analytics/process-conference`, { method: 'POST', body: form });
                assert.notEqual(confirmation.status, 202);
                assert.deepEqual(await countImportRows(), { editions: 0, papers: 0, author_links: 0 });
            }
        });

        await t.test('rows cannot be excluded without acknowledgement', async () => {
            const confirmation = await fetch(`${baseUrl}/api/analytics/process-conference`, {
                method: 'POST', body: uploadForm(workbook, mapping)
            });
            assert.equal(confirmation.status, 400);
            assert.match((await confirmation.json()).error, /Confirm the excluded workbook rows/);
            assert.deepEqual(await countImportRows(), { editions: 0, papers: 0, author_links: 0 });
        });

        await t.test('confirmed mapping persists the exact mapped papers and authors', async () => {
            const form = uploadForm(workbook, mapping);
            form.append('conferenceName', 'Mapped conference');
            form.append('conferenceYear', '2026');
            form.append('confirmExcluded', 'true');
            const confirmation = await fetch(`${baseUrl}/api/analytics/process-conference`, { method: 'POST', body: form });
            assert.equal(confirmation.status, 202);
            const { importId } = await confirmation.json();
            assert.equal((await waitForImport(importId)).status, 'done');

            const persisted = await db.withWorkspace(workspaceId, async () => {
                const papers = await db.query('SELECT external_submission_id, title FROM paper ORDER BY external_submission_id');
                const authors = await db.query(`
                    SELECT p.external_submission_id, participant.external_person_id, researcher.first_name, researcher.last_name
                    FROM paper_author_new pa
                    JOIN paper p ON p.id = pa.paper_id
                    JOIN participant ON participant.id = pa.participant_id
                    JOIN researcher ON researcher.id = participant.researcher_id
                    ORDER BY p.external_submission_id, participant.external_person_id
                `);
                return { papers: papers.rows, authors: authors.rows };
            });
            assert.deepEqual(persisted.papers, [
                { external_submission_id: 701, title: 'Mapped paper one' },
                { external_submission_id: 702, title: 'Mapped paper two' }
            ]);
            assert.deepEqual(persisted.authors, [
                { external_submission_id: 701, external_person_id: 91, first_name: 'Ada', last_name: 'Lovelace' },
                { external_submission_id: 701, external_person_id: 92, first_name: 'Grace', last_name: 'Hopper' },
                { external_submission_id: 702, external_person_id: 93, first_name: 'Edsger', last_name: 'Dijkstra' }
            ]);
        });

        await t.test('conflicting committee person numbers require acknowledgement and skip only the affected authors', async () => {
            const fixture = new ExcelJS.Workbook();
            fixture.addWorksheet('Submissions').addRows([['#', 'Title'], [1, 'Identity conflict test']]);
            fixture.addWorksheet('Program committee').addRows([
                ['#', 'Person #', 'First name', 'Last name', 'Email', 'Country', 'Affiliation', 'Role'],
                [1, 91, 'Different', 'Person', 'committee@example.test', null, null, 'pc_member'],
                [2, 92, 'Grace', 'Hopper', 'grace@example.test', null, null, 'pc_member']
            ]);
            fixture.addWorksheet('Authors').addRows([
                ['Submission #', 'Person #', 'First name', 'Last name', 'Email'],
                [1, 91, 'Ada', 'Lovelace', 'ada@example.test'],
                [1, 92, 'Grace', 'Hopper', 'GRACE@example.test']
            ]);
            const buffer = await fixture.xlsx.writeBuffer();
            const response = await fetch(`${baseUrl}/api/analytics/preview-import`, {
                method: 'POST', body: uploadForm(buffer)
            });
            assert.equal(response.status, 200);
            const preview = await response.json();
            const authors = preview.sheets.find(sheet => sheet.key === 'authors');
            assert.deepEqual(authors.rows, { ready: 1, excluded: 1 });
            assert.equal(authors.personNumberConflicts, 1);
            assert.equal(authors.excludedRows[0].row, 2);
            assert.match(authors.excludedRows[0].reason, /91.*different person.*Program committee/);

            const confirm = (acknowledge) => {
                const form = uploadForm(buffer, preview.mapping);
                form.append('conferenceName', 'Identity conflict test');
                if (acknowledge) form.append('confirmExcluded', 'true');
                return fetch(`${baseUrl}/api/analytics/process-conference`, { method: 'POST', body: form });
            };
            assert.equal((await confirm(false)).status, 400);
            const confirmation = await confirm(true);
            assert.equal(confirmation.status, 202);
            const { importId } = await confirmation.json();
            const result = await waitForImport(importId);
            assert.equal(result.status, 'done');
            assert.equal(result.authorSummary.linksAdded, 1);
            assert.equal(result.authorSummary.skipped.conflictingPersonNumber, 1);
            assert.equal(result.authorSummary.skipped.unresolvedParticipant, 0);
        });
    } finally {
        if (server) await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM workspace WHERE id = ANY($1::uuid[])', [[workspaceId, otherWorkspaceId]]);
        await db.end();
    }
});
