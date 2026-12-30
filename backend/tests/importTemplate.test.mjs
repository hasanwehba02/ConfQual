import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import appModule from '../app.js';
import db from '../config/database.js';
import runImporter from '../importer/runImporter.js';

after(() => db.end());

test('the downloaded template, filled in by hand, imports a small conference', { skip: !process.env.DATABASE_URL }, async t => {
    const server = appModule.createApp().listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const workspace = randomUUID();
    const directory = await mkdtemp(join(tmpdir(), 'confqual-template-'));
    await db.query("INSERT INTO workspace (id, name) VALUES ($1, 'Synthetic template test')", [workspace]);
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM workspace WHERE id = $1', [workspace]);
        await rm(directory, { recursive: true, force: true });
    });
    const response = await fetch(`http://127.0.0.1:${server.address().port}/import-template.xlsx`);
    assert.match(response.headers.get('content-disposition'), /confqual-import-template\.xlsx/);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Buffer.from(await response.arrayBuffer()));
    // Types values under the headings they belong to, as a person would.
    const fill = (name, ...rows) => {
        const sheet = workbook.getWorksheet(name);
        const heading = sheet.getRow(1).values;
        for (const row of rows) {
            for (const key of Object.keys(row)) assert.ok(heading.includes(key), `${name}: ${key}`);
            sheet.addRow(heading.slice(1).map(key => row[key] ?? null));
        }
    };
    fill('Submissions', { '#': 1, Title: 'First paper', Decision: 'accept' }, { '#': 2, Title: 'Second paper' });
    fill('Program committee', ...['Ada', 'Bert'].map((name, i) => ({ '#': i + 1, 'Person #': i + 1, 'First name': name, 'Last name': 'Reviewer', Email: `${name}@example.test`.toLowerCase(), Role: 'PC member' })));
    fill('Authors', { 'Submission #': 1, 'First name': 'Cleo', 'Last name': 'Author', Email: 'cleo@example.test', 'Person #': 9, 'Corresponding?': 'yes' });
    fill('Submission assignment', { 'Member #': 1, 'Submission #': 1 }, { 'Member #': 2, 'Submission #': 1 });
    fill('Conflicts of interest', { 'Member #': 2, 'Submission #': 1 });
    fill('Reviews', { '#': 1, 'Submission #': 1, 'Member #': 1, 'Review #': 1, Version: 1, Review: 'A clear paper with a sound method.', 'Total score': 2 });
    const file = join(directory, 'filled.xlsx');
    await workbook.xlsx.writeFile(file);
    await db.withWorkspace(workspace, async () => {
        await runImporter(file, { name: 'Template test', year: 2027 });
        const { rows: [counts] } = await db.query(`SELECT (SELECT count(*)::int FROM paper) AS papers, (SELECT count(*)::int FROM review WHERE total_score = 2) AS reviews,
            (SELECT count(*)::int FROM assignment) AS assignments, (SELECT count(*)::int FROM conflict) AS conflicts,
            (SELECT count(*)::int FROM evaluator) AS committee, (SELECT count(*)::int FROM paper_author_new) AS authors`);
        assert.deepEqual(counts, { papers: 2, reviews: 1, assignments: 2, conflicts: 1, committee: 2, authors: 1 });
    });
});
