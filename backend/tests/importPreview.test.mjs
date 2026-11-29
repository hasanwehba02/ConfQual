import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import appModule from '../app.js';
import db from '../config/database.js';
import analyticsController from '../controllers/analyticsController.js';
import importStatusModule from '../services/importStatusStore.js';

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
        if (!['queued', 'running', 'cancel_requested'].includes(status.status)) return status;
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
            const history = await fetch(`${baseUrl}/api/analytics/import-status`);
            const failed = (await history.json()).runs.find(run => run.requestedMetadata.name === 'Invalid mapped conference');
            assert.equal(failed.status, 'error');
            assert.match(failed.error, /Choose a column|Resolve|mapped|column/i);
        });

        await t.test('rows cannot be excluded without acknowledgement', async () => {
            const form = uploadForm(workbook, mapping);
            form.append('conferenceName', 'Unacknowledged exclusions');
            const confirmation = await fetch(`${baseUrl}/api/analytics/process-conference`, {
                method: 'POST', body: form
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
            const completed = await waitForImport(importId);
            assert.equal(completed.status, 'done');
            assert.deepEqual(completed.reconciliation.totals, {
                papers: 2, participants: 3, author_links: 3, assignments: 0, bids: 0,
                conflicts: 0, reviews: 0, comments: 0, metareviews: 0
            });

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

            const repeat = uploadForm(workbook, mapping);
            repeat.append('conferenceName', 'Mapped conference');
            repeat.append('conferenceYear', '2026');
            repeat.append('confirmExcluded', 'true');
            const repeated = await fetch(`${baseUrl}/api/analytics/process-conference`, { method: 'POST', body: repeat });
            assert.equal(repeated.status, 202);
            const repeatedBody = await repeated.json();
            assert.equal(repeatedBody.reused, true);
            assert.equal(repeatedBody.importId, importId);
            assert.deepEqual(await countImportRows(), { editions: 1, papers: 2, author_links: 3 });

            const changedMapping = uploadForm(workbook, {
                ...mapping, submissions: { submissionId: 3, title: 2 }
            });
            changedMapping.append('conferenceName', 'Mapped conference');
            changedMapping.append('conferenceYear', '2026');
            changedMapping.append('confirmExcluded', 'true');
            assert.equal((await fetch(`${baseUrl}/api/analytics/process-conference`, {
                method: 'POST', body: changedMapping
            })).status, 400);

            const changedWorkbook = uploadForm(await remappedWorkbook('Unused', 'Changed source paper'), mapping);
            changedWorkbook.append('conferenceName', 'Mapped conference');
            changedWorkbook.append('conferenceYear', '2026');
            changedWorkbook.append('confirmExcluded', 'true');
            assert.equal((await fetch(`${baseUrl}/api/analytics/process-conference`, {
                method: 'POST', body: changedWorkbook
            })).status, 400);

            const history = await fetch(`${baseUrl}/api/analytics/import-status`);
            assert.equal(history.status, 200);
            const runs = (await history.json()).runs;
            assert.ok(runs.some(run => run.id === importId && run.status === 'done' && run.sourceName === 'remapped.xlsx'));
            assert.equal((await fetch(`${baseUrl}/api/analytics/import-status/${importId}`, {
                headers: { 'x-test-workspace': 'other' }
            })).status, 404);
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

        await t.test('workbook uploads are removed on success, rejection, and background failure', async (subtest) => {
            const directory = await mkdtemp(join(tmpdir(), 'confqual-import-cleanup-'));
            subtest.after(() => rm(directory, { recursive: true, force: true }));
            const fixture = new ExcelJS.Workbook();
            fixture.addWorksheet('Submissions').addRows([['#', 'Title'], [1, 'Cleanup test paper']]);
            const buffer = await fixture.xlsx.writeBuffer();
            async function uploadPath(name, data = buffer) {
                const path = join(directory, `${name}.xlsx`);
                await writeFile(path, data);
                return path;
            }
            const expectRemoved = path => assert.rejects(access(path), { code: 'ENOENT' });
            const capture = () => ({ status() { return this; }, json(payload) { this.body = payload; } });
            const { previewUpload, saveImportMapping, processUpload } = analyticsController;
            for (const [handler, body] of [[previewUpload, {}], [saveImportMapping, { name: 'Cleanup test mapping', mapping: '{}' }]]) {
                const path = await uploadPath('preview');
                await db.withWorkspace(workspaceId, () => handler({ file: { path }, workspaceId, body }, capture(), assert.ifError));
                await expectRemoved(path);
            }
            for (const outcome of ['done', 'error']) {
                const path = await uploadPath(outcome, outcome === 'error' ? 'This is a text file.' : buffer);
                const busyPath = await uploadPath('working');
                const res = capture();
                const body = { conferenceName: `Cleanup test ${outcome}` };
                await processUpload({ file: { path }, workspaceId, body }, res, assert.ifError);
                assert.ok(res.body.importId);
                let busyError;
                await previewUpload({ file: { path: busyPath }, workspaceId, body: {} }, {}, error => { busyError = error; });
                assert.equal(busyError.statusCode, 503);
                await expectRemoved(busyPath);
                assert.equal((await waitForImport(res.body.importId)).status, outcome);
                await expectRemoved(path);
            }
        });

        await t.test('custom fields survive saved mappings and enforce visibility on the read API', async () => {
            const fixture = new ExcelJS.Workbook();
            fixture.addWorksheet('Submissions').addRows([
                ['#', 'Title', 'Track', 'Chair rating', 'Poster'],
                [701, 'Demo', 'Systems', 4.5, false]
            ]);
            const buffer = await fixture.xlsx.writeBuffer();
            const customFields = [
                { column: 3, name: 'Track', type: 'text', visibility: 'workspace' },
                { column: 4, name: 'Chair rating', type: 'number', visibility: 'chairs' },
                { column: 5, name: 'Poster', type: 'boolean', visibility: 'workspace' }
            ];
            const post = (route, body) => fetch(`${baseUrl}/api/analytics/${route}`, {
                method: 'POST', headers: { 'x-test-role': 'chair' }, body
            });
            const invalid = uploadForm(buffer, { customFields: [{ ...customFields[0], type: 'number' }] });
            invalid.append('conferenceName', 'Invalid custom field test');
            const before = await countImportRows();
            assert.equal((await post('process-conference', invalid)).status, 400);
            assert.deepEqual(await countImportRows(), before);

            const save = uploadForm(buffer, { customFields });
            save.append('name', 'Typed columns');
            assert.equal((await post('import-mappings', save)).status, 201);
            const apply = uploadForm(buffer);
            apply.append('savedMappingName', 'Typed columns');
            const response = await post('preview-import', apply);
            assert.equal(response.status, 200);
            const preview = await response.json();
            assert.equal(preview.canImport, true);
            assert.deepEqual(preview.mapping.customFields, customFields);
            const confirm = uploadForm(buffer, preview.mapping);
            confirm.append('conferenceName', 'Custom field test');
            const started = await post('process-conference', confirm);
            assert.equal(started.status, 202);
            assert.equal((await waitForImport((await started.json()).importId)).status, 'done');
            const edition = await db.withWorkspace(workspaceId, async () =>
                (await db.query("SELECT edition_id FROM submission_custom_field WHERE name = 'Track'")).rows[0].edition_id);
            const read = async (role, workspace = '') => {
                const res = await fetch(`${baseUrl}/api/analytics/paper-custom-fields?conferenceId=${edition}&role=admin`, {
                    headers: { 'x-test-role': role, 'x-test-workspace': workspace }
                });
                assert.equal(res.status, 200);
                return Object.fromEntries((await res.json()).fields.map(field => [field.name, field.paper_values['701']]));
            };
            assert.deepEqual(await read('viewer'), { Track: 'Systems', Poster: false });
            assert.deepEqual(await read('chair'), { Track: 'Systems', Poster: false, 'Chair rating': 4.5 });
            assert.deepEqual(await read('admin', 'other'), {});
            await db.withWorkspace(workspaceId, () => db.query(
                `INSERT INTO settings (is_anonymized) VALUES (true)
                 ON CONFLICT (workspace_id) DO UPDATE SET is_anonymized = true`
            ));
            assert.deepEqual(await read('chair'), {});
        });
        await t.test('different app workers preserve live imports and recover expired runs', () => db.withWorkspace(workspaceId, async () => {
            const { ImportCancelledError, ImportStatusStore } = importStatusModule;
            const worker = new ImportStatusStore();
            const observer = new ImportStatusStore();
            const details = {
                targetKey: '1'.repeat(64), sourceSha256: '2'.repeat(64), sourceName: 'recovery.xlsx',
                actorUserId: null, requestedMetadata: { name: 'Recovery test' }, mappingSignature: null
            };
            const { run } = await worker.start(workspaceId, details);
            assert.equal((await observer.get(run.id, workspaceId)).status, 'queued');
            await assert.rejects(observer.start(workspaceId, { ...details, sourceSha256: '3'.repeat(64) }), /active import/);
            assert.equal((await observer.cancel(run.id, workspaceId)).status, 'cancel_requested');
            await worker.heartbeat(run.id, workspaceId);
            assert.equal(worker.signal(run.id).aborted, true);
            assert.equal((await worker.fail(run.id, workspaceId, new ImportCancelledError())).status, 'cancelled');

            const { run: old } = await worker.start(workspaceId, details);
            await db.query("UPDATE import_run SET updated_at = now() - interval '2 minutes' WHERE id = $1", [old.id]);
            assert.equal((await observer.get(old.id, workspaceId)).status, 'interrupted');
            const { run: replacement } = await observer.start(workspaceId, details);
            assert.equal(replacement.id, old.id);
            assert.equal(await worker.fail(old.id, workspaceId, new Error('Old worker stopped')), null);
            assert.equal((await observer.get(replacement.id, workspaceId)).status, 'queued');
            await observer.fail(replacement.id, workspaceId, new Error('Test complete'));
        }));

        await t.test('an upload cannot silently append to an edition imported before history existed', async () => {
            await db.withWorkspace(workspaceId, async () => {
                const { rows: [series] } = await db.query("INSERT INTO conference_series (name) VALUES ('Existing edition test') RETURNING id");
                const { rows: [edition] } = await db.query('INSERT INTO edition (conference_id, year) VALUES ($1, 2025) RETURNING id', [series.id]);
                await db.query("INSERT INTO paper (edition_id, external_submission_id, title) VALUES ($1, 1, 'Kept paper')", [edition.id]);
            });
            const fixture = new ExcelJS.Workbook();
            fixture.addWorksheet('Submissions').addRows([['#', 'Title'], [2, 'New paper']]);
            const form = uploadForm(await fixture.xlsx.writeBuffer());
            form.append('conferenceName', 'Existing edition test');
            form.append('conferenceYear', '2025');
            const response = await fetch(`${baseUrl}/api/analytics/process-conference`, { method: 'POST', body: form });
            assert.equal(response.status, 202);
            const result = await waitForImport((await response.json()).importId);
            assert.equal(result.status, 'error');
            assert.match(result.error, /edition already has data/i);
            await db.withWorkspace(workspaceId, async () => {
                const { rows } = await db.query(`
                    SELECT p.title FROM paper p JOIN edition e ON e.id = p.edition_id
                    JOIN conference_series s ON s.id = e.conference_id WHERE s.name = 'Existing edition test'`);
                assert.deepEqual(rows, [{ title: 'Kept paper' }]);
            });
        });

        await t.test('purge clears import history only in the authorized workspace', async () => {
            await db.withWorkspace(otherWorkspaceId, () => db.query(`
                INSERT INTO import_run (target_key, source_sha256, source_name, status, stage)
                VALUES (repeat('a', 64), repeat('b', 64), 'other-workspace.xlsx', 'error', 'Failed')`
            ));
            const reset = role => fetch(`${baseUrl}/api/analytics/reset`, { method: 'POST', headers: { 'x-test-role': role } });
            assert.equal((await reset('chair')).status, 403);
            const runCount = async id => db.withWorkspace(id, async () => (await db.query(
                'SELECT count(*)::int AS runs FROM import_run'
            )).rows[0].runs);
            assert.ok(await runCount(workspaceId) > 0);
            assert.equal((await reset('admin')).status, 200);
            assert.equal(await runCount(workspaceId), 0);
            assert.equal(await runCount(otherWorkspaceId), 1);
        });
    } finally {
        if (server) await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM workspace WHERE id = ANY($1::uuid[])', [[workspaceId, otherWorkspaceId]]);
        await db.end();
    }
});
