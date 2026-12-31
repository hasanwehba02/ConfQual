import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The upload directory is made when the application loads, so its content can be checked here.
const temporary = await mkdtemp(join(tmpdir(), 'confqual-csv-test-'));
process.env.TMPDIR = temporary;
const { default: appModule } = await import('../app.js');
const { default: db } = await import('../config/database.js');
const { default: csv } = await import('../importer/csvWorkbook.js');
const { default: limitsModule } = await import('../importer/workbookLimits.js');
const { default: samples } = await import('../utils/sampleWorkbook.js');

const { limits } = limitsModule;
test.after(async () => {
    await db.end();
    await rm(temporary, { recursive: true, force: true });
});

// Files as multer leaves them on disk.
async function combine(files) {
    const directory = await mkdtemp(join(temporary, 'case-'));
    const stored = await Promise.all(Object.entries(files).map(async ([originalname, content], index) => {
        const data = Buffer.from(content);
        await writeFile(join(directory, String(index)), data);
        return { path: join(directory, String(index)), originalname, size: data.length };
    }));
    return csv.combineCsvFiles(stored);
}
const read = async files => csv.readCsvWorkbook((await combine(files)).path);
const cells = sheet => sheet.getSheetValues().slice(1).map(row => row?.slice(1));

test('CSV text is read exactly, whatever the delimiter, line ends and quoting', async () => {
    const expected = [['#', 'Title', 'Note, or; both'], [1, 'Says "yes", twice', 'line one\nline two'], [], [2, 'Zoë 研究', '=1+1']];
    for (const delimiter of [',', ';', '\t']) {
        for (const end of ['\n', '\r\n', '\r']) {
            const text = [['#', 'Title', '"Note, or; both"'], ['1', '"Says ""yes"", twice"', `"line one${end}line two"`], [], ['2', 'Zoë 研究', '=1+1']]
                .map(row => row.join(delimiter)).join(end);
            const sheet = (await read({ 'Submissions.csv': `\uFEFF${text}` })).getWorksheet('Submissions');
            assert.deepEqual(cells(sheet), expected, JSON.stringify([delimiter, end]));
        }
    }
    const values = ['007', '1e5', 'true', '2026-01-02', '1.50', '#REF!', '12345678901234567890', '-3', '0.5', ' 7 '];
    const sheet = (await read({ 'Submissions.csv': `Title\n${values.join('\n')}` })).getWorksheet('Submissions');
    assert.deepEqual(cells(sheet).slice(1).flat(), ['007', '1e5', 'true', '2026-01-02', '1.50', '#REF!', '12345678901234567890', -3, 0.5, ' 7 ']);
});

test('a file is matched to its sheet by name, and a doubtful name is refused', async () => {
    const workbook = await read({ 'submissions.CSV': '#', 'CAiSE 2026 - Superseded reviews.csv': '#', 'pc_topics (2).csv': '#', 'Author.csv': '#', 'Assignments.csv': '#' });
    assert.deepEqual(workbook.worksheets.map(sheet => sheet.name).sort(), ['Authors', 'PC topics', 'Submission assignment', 'Submissions', 'Superseded reviews']);
    await assert.rejects(combine({ 'old_reviews.csv': '#' }), /old_reviews\.csv is not named after a sheet.*Superseded reviews/);
    await assert.rejects(combine({ 'Authors.csv': '#', 'author.csv': '#' }), /Two files hold the Authors sheet/);
});

test('unreadable or ambiguous content is refused with a correction message', async () => {
    await assert.rejects(combine({ 'Authors.csv': Buffer.from('Name\nZo\xeb', 'latin1') }), /Authors\.csv is not UTF-8 text/);
    await assert.rejects(combine({ 'Authors.csv': Buffer.from('\uFEFFName', 'utf16le') }), /not UTF-8/);
    await assert.rejects(combine({ 'Authors.csv': 'PK\u0003\u0004\0\0' }), /not UTF-8/);
    await assert.rejects(read({ 'Authors.csv': 'a,b\n"open,1\n' }), /Authors file is not valid CSV/);
    await assert.rejects(read({ 'Authors.csv': 'a,b\n"x"y,1\n' }), /Authors file is not valid CSV/);
    await assert.rejects(read({ 'Submissions.csv': '#;Title;Submitted\n1;A;2026-04-03\n2;B;03.04.2026 10:00' }), /Submissions, row 3: the order of day and month/);
    const reviews = await read({ 'Reviews.csv': 'Review;Total score\n1,5;1,5' });
    assert.deepEqual(cells(reviews.getWorksheet('Reviews'))[1], ['1,5', 1.5]);
});

test('the workbook limits apply to each CSV file and to all of them together', async () => {
    const rows = count => 'a\n'.repeat(count);
    await read({ 'Submissions.csv': rows(limits.sheetRows) });
    await assert.rejects(read({ 'Submissions.csv': rows(limits.sheetRows + 1) }), /row count limit/);
    await assert.rejects(read({ 'Submissions.csv': '\n'.repeat(limits.sheetRows + 2) }), /row count limit/);
    await assert.rejects(read({ 'Submissions.csv': rows(20000), 'Authors.csv': rows(20000), 'Bids.csv': 'a' }), /row count limit/);
    await assert.rejects(read({ 'Submissions.csv': ','.repeat(limits.columns) }), /worksheet dimensions limit/);
    await assert.rejects(read({ 'Submissions.csv': 'a,a,a,a\n'.repeat(15001), 'Authors.csv': 'a,a,a,a\n'.repeat(15000) }), /cell count limit/);
    await assert.rejects(combine({ 'Submissions.csv': Buffer.alloc(limits.partBytes + 1, 'a') }), /file size limit/);
    const large = Buffer.alloc(limits.partBytes, 'a');
    await assert.rejects(combine({ 'Submissions.csv': large, 'Authors.csv': large, 'Bids.csv': large, 'Reviews.csv': large }), /file size limit/);
});

test('the same data as a workbook and as CSV files gives the same rows and the same report', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires a disposable migrated test database'
}, async t => {
    const workspaces = [randomUUID(), randomUUID()];
    for (const id of workspaces) await db.query("INSERT INTO workspace (id, name) VALUES ($1, 'Synthetic CSV test')", [id]);
    const app = appModule.createApp({
        privilegedMfaMiddleware(_req, _res, next) { next(); },
        authMiddleware(req, _res, next) {
            req.user = { sub: 'csv-test-user', aal: 'aal2', amr: [{ method: 'totp' }], app_metadata: { confqual_access_approved: true } };
            req.authUser = { id: req.user.sub, app_metadata: { confqual_access_approved: true } };
            next();
        },
        workspaceMiddleware(req, _res, next) {
            req.workspaceId = req.get('x-test-workspace');
            req.workspaceRole = 'chair';
            db.withWorkspace(req.workspaceId, () => next());
        }
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM workspace WHERE id = ANY($1)', [workspaces]);
    });
    const call = async (workspace, path, body) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/analytics/${path}`, {
            method: body ? 'POST' : 'GET', headers: { 'x-test-workspace': workspace }, body
        });
        return { status: response.status, body: await response.json() };
    };
    const form = (files, fields = {}) => {
        const data = new FormData();
        for (const [name, content] of files) data.append('excelFile', new Blob([content], { type: name.endsWith('.csv') ? 'text/csv'
            : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), name);
        for (const [key, value] of Object.entries(fields)) data.append(key, value);
        return data;
    };
    const importFiles = async (workspace, files) => {
        const preview = await call(workspace, 'preview-import', form(files));
        assert.equal(preview.status, 200, JSON.stringify(preview.body));
        const started = await call(workspace, 'process-conference', form(files, {
            conferenceName: 'CSV conference', conferenceYear: '2026', mapping: JSON.stringify(preview.body.mapping), confirmExcluded: 'true'
        }));
        assert.equal(started.status, 202, JSON.stringify(started.body));
        for (;;) {
            const { body } = await call(workspace, `import-status/${started.body.importId}`);
            if (!['queued', 'running'].includes(body.status)) return { preview: preview.body, reused: started.body.reused, run: body };
            await new Promise(resolve => setTimeout(resolve, 50));
        }
    };

    const workbook = samples.sampleWorkbook(2026);
    workbook.getWorksheet('Submissions').addRows([['041', '=1+1', null, '2026-01-05 09:30'], ['1e1', 'Number that is not an ID'], [42, '1984'], [], [1, 'Repeated']]);
    // Rows for paper 42 that match nobody, a ticked box, and a person number written with zeros.
    workbook.getWorksheet('Authors').addRows([[42, 'No', 'Number'], [41, 'Zoë, "Z"', '研究', 'zoe@example.test', null, 'Line one\nLine two', '0900', true]]);
    workbook.getWorksheet('Conflicts of interest').addRows([[999, 42], [2, 41]]);
    // The review layout with one more number column, which is recognized by its number cells.
    workbook.addWorksheet('Superseded reviews').addRows([['#', 'Submission #', 'Member #', 'Member #', 'Member name', 'Review #', 'Version', 'Review', 'Scores', 'Total score'],
        [1, 1, 2, 2, 'Bruno', 1, 1, 'An older text', 'Overall: 1', 1.5]]);
    workbook.addWorksheet('Metareviews').addRows([['Submission #', 'Member #', 'Member name', 'Recommendation', 'Text', null, 'Date', 'Time'], [1, 1, null, 'accept', 'Agreed; accept', null, '2026-03-20', '09:00']]);
    const quote = value => {
        const text = value === true ? 'TRUE' : String(value ?? '');
        return /[;,"\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
    };
    // One file as a European spreadsheet app writes it, with semicolons, a byte order mark and Windows line ends.
    const files = workbook.worksheets.map(sheet => {
        const [delimiter, end, start] = sheet.name === 'Authors' ? [';', '\r\n', '\uFEFF'] : [',', '\n', ''];
        const rows = Array.from({ length: sheet.rowCount }, (_, i) => Array.from({ length: sheet.columnCount }, (_, k) => quote(sheet.getRow(i + 1).getCell(k + 1).value)));
        return [`${sheet.name}.csv`, start + rows.map(row => row.join(delimiter)).join(end)];
    });

    const [excel, text] = [await importFiles(workspaces[0], [['sample.xlsx', await workbook.xlsx.writeBuffer()]]), await importFiles(workspaces[1], files)];
    assert.equal(excel.run.status, 'done', excel.run.error);
    assert.equal(text.run.status, 'done', text.run.error);
    for (const { preview } of [excel, text]) preview.otherSheets.sort();
    assert.deepEqual(text.preview, excel.preview);
    assert.deepEqual(text.run.reconciliation, excel.run.reconciliation);
    assert.deepEqual([excel.run.sourceFormat, text.run.sourceFormat], ['easychair-xlsx', 'csv']);
    assert.match(text.run.sourceName, /^Authors\.csv, Bids\.csv, /);

    const { rows: tables } = await db.query(`SELECT c.table_name AS name FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
        WHERE table_schema = 'public' AND column_name = 'workspace_id' AND table_type = 'BASE TABLE' AND table_name NOT IN ('import_run', 'edition_sentiment') -- the second is the progress of background work
            AND has_table_privilege('confqual_app', to_regclass(format('public.%I', table_name)), 'SELECT')`);
    // Every stored value except keys, which differ, and the scores that are computed afterwards. The links are compared by number.
    const stored = workspace => db.withWorkspace(workspace, async () => {
        const result = {};
        for (const { name } of tables) {
            const { rows } = await db.query(`SELECT to_jsonb(t) AS row FROM "${name}" t WHERE workspace_id = $1`, [workspace]);
            result[name] = rows.map(({ row }) => JSON.stringify(Object.fromEntries(Object.entries(row)
                .filter(([key]) => !/(^id|_id|_at|^sentiment.*)$/.test(key) || /^(external|submitted|last_updated)/.test(key))))).sort();
        }
        for (const [name, columns] of Object.entries({ assignment: '1', bid: 'x.bid', conflict: '1', review: 'x.review_number', comment: '1', meta_review: '1' })) {
            const { rows } = await db.query(`SELECT p.external_submission_id AS paper, m.external_person_id AS person, ${columns} AS value
                FROM ${name} x JOIN paper p ON p.id = x.paper_id JOIN participant m ON m.id = (to_jsonb(x)->>'participant_id')::int ORDER BY 1, 2, 3`);
            result[`${name} links`] = rows;
        }
        return result;
    });
    const [fromExcel, fromCsv] = [await stored(workspaces[0]), await stored(workspaces[1])];
    assert.deepEqual(fromCsv, fromExcel);
    for (const name of ['paper', 'review', 'comment', 'bid', 'participant', 'paper_author_new', 'conflict links', 'review links', 'meta_review links']) assert.ok(fromCsv[name].length, name);
    const paper = number => JSON.parse(fromCsv.paper.find(row => JSON.parse(row).external_submission_id === number));
    assert.equal(paper(41).title, '=1+1');
    assert.equal(paper(41).conflicts_complete, true);
    assert.equal(paper(42).conflicts_complete, false, 'rows that match nobody leave the conflicts of the paper incomplete');

    // Another selection order and file name are still the same data.
    const repeated = await importFiles(workspaces[1], files.toReversed().map(([name, content]) => [name.toLowerCase(), content]));
    assert.equal(repeated.reused, true);

    const mixed = await call(workspaces[1], 'preview-import', form([['a.xlsx', 'x'], ['Authors.csv', '#']]));
    assert.deepEqual([mixed.status, mixed.body.error], [400, 'Choose one .xlsx workbook, or only .csv files.']);
    const large = 'a'.repeat(limits.partBytes);
    const oversized = await call(workspaces[1], 'preview-import', form(['Submissions', 'Authors', 'Bids', 'Reviews'].map(name => [`${name}.csv`, large])));
    assert.deepEqual([oversized.status, oversized.body.error], [400, 'The CSV files are too large. Together they can have up to 25 MB.']);
    assert.equal((await call(workspaces[1], 'preview-import', form([['Unknown.csv', 'x']]))).status, 400);
    for (const directory of (await readdir(temporary)).filter(name => name.startsWith('confqual-uploads-'))) {
        assert.deepEqual(await readdir(join(temporary, directory)), [], 'no upload is left behind');
    }
});
