import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ExcelJS from 'exceljs';
import db from '../config/database.js';
import runImporter from '../importer/runImporter.js';
import sentimentJobs from '../services/sentimentJobs.js';

async function withSyntheticWorkspace(callback) {
    const id = randomUUID();
    await db.query('INSERT INTO workspace (id, name) VALUES ($1, $2)', [id, 'Synthetic EasyChair test']);
    try {
        return await db.withWorkspace(id, callback);
    } finally {
        await db.query('DELETE FROM workspace WHERE id = $1', [id]);
    }
}

async function getPapers() {
    const result = await db.query(`
        SELECT external_submission_id, title, submitted_at::text, last_updated_at::text
        FROM paper ORDER BY external_submission_id
    `);
    return result.rows;
}

async function getAuthorLinks() {
    const result = await db.query(`
        SELECT p.external_submission_id, participant.external_person_id, researcher.first_name,
            pa.author_order, pa.is_corresponding
        FROM paper_author_new pa
        JOIN paper p ON p.id = pa.paper_id
        JOIN participant ON participant.id = pa.participant_id
        JOIN researcher ON researcher.id = participant.researcher_id
        ORDER BY p.external_submission_id, pa.author_order
    `);
    return result.rows;
}

test('EasyChair XLSX imports reconcile against PostgreSQL', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires a disposable migrated test database'
}, async (t) => {
    const url = new URL(process.env.DATABASE_URL);
    const local = url.hostname === '127.0.0.1' && url.port === '55439' && url.pathname === '/confqual_support_trial';
    const ci = process.env.GITHUB_ACTIONS === 'true' && url.hostname === 'localhost' &&
        url.port === '5432' && url.pathname === '/confqual_test';
    assert.ok(local || ci, 'Import fixtures require the designated disposable database');

    const directory = await mkdtemp(join(tmpdir(), 'confqual-easychair-'));
    t.after(async () => {
        await db.end();
        await rm(directory, { recursive: true, force: true });
    });

    async function importWorkbook(workbook, name) {
        const file = join(directory, name + '.xlsx');
        await workbook.xlsx.writeFile(file);
        return (await runImporter(file, { name, year: 2026 })).authorSummary;
    }

    await t.test('a scheduling failure after the import logs no error details', () => withSyntheticWorkspace(async () => {
        const workbook = new ExcelJS.Workbook();
        workbook.addWorksheet('Submissions').addRows([['Submission #', 'Title'], [1, 'Synthetic']]);
        const schedule = mock.method(sentimentJobs, 'scheduleImportedSentiment', () => { throw new Error('private record'); });
        const log = mock.method(console, 'error', () => {});
        try {
            await importWorkbook(workbook, 'Unscheduled');
            assert.equal(schedule.mock.callCount(), 1);
            assert.deepEqual(log.mock.calls.map(call => call.arguments), [['Could not schedule post-import sentiment analysis:', 'Error']]);
        } finally {
            schedule.mock.restore();
            log.mock.restore();
        }
    }));

    await t.test('standard sheets preserve paper and author data', () => withSyntheticWorkspace(async () => {
        const workbook = new ExcelJS.Workbook();
        workbook.addWorksheet('Submissions').addRows([
            ['Submission #', 'Title', null, 'Submitted', 'Last updated'],
            [42, 'Étude sur la qualité', null, '2026-01-01 12:00:00', '2026-01-02 12:00:00']
        ]);
        workbook.addWorksheet('Authors').addRows([
            ['Submission #', 'First name', 'Last name', 'Email', 'Country', 'Affiliation', 'Person #', 'Corresponding?'],
            [42, 'İpek', 'Örnek', 'ipek@example.test', 'TR', 'Example University', 7, '✔'],
            [42, 'Ana', 'Silva', 'ana@example.test', 'PT', 'Example Institute', 8]
        ]);

        const summary = await importWorkbook(workbook, 'Standard EasyChair');

        assert.deepEqual(summary, {
            rows: 2, linksAdded: 2, duplicateLinks: 0,
            skipped: { blankRow: 0, missingSubmissionId: 0, missingPersonId: 0, unknownSubmission: 0, conflictingPersonNumber: 0, unresolvedParticipant: 0 }
        });
        assert.deepEqual(await getPapers(), [{
            external_submission_id: 42, title: 'Étude sur la qualité',
            submitted_at: '2026-01-01 12:00:00', last_updated_at: '2026-01-02 12:00:00'
        }]);
        assert.deepEqual(await getAuthorLinks(), [
            { external_submission_id: 42, external_person_id: 7, first_name: 'İpek', author_order: 1, is_corresponding: true },
            { external_submission_id: 42, external_person_id: 8, first_name: 'Ana', author_order: 2, is_corresponding: false }
        ]);
    }));

    await t.test('renamed headers, aliases, and skipped author rows reconcile', () => withSyntheticWorkspace(async () => {
        const workbook = new ExcelJS.Workbook();
        workbook.addWorksheet('Submissions').addRows([
            ['ID', 'Paper title'],
            [20, 'Valid paper', null, '   '],
            [21, null],
            [null, 'Missing paper number']
        ]);
        const author = ['author@example.test', 12, 'Mina', 'Park', 'KR', 'Example', 20, null, 'yes'];
        workbook.addWorksheet('Authors sheet').addRows([
            ['Email', 'Member #', 'First name', 'Last name', 'Country', 'Affiliation', 'Submission #', 'Notes', 'Corresponding'],
            author,
            author,
            ['author@example.test', 12, 'Mina', 'Park', 'KR', 'Example', 21],
            ['missing@example.test', null, 'Missing', 'Number', 'KR', 'Example', 20],
            [],
            ['author@example.test', 12, 'Mina', 'Park']
        ]);

        const summary = await importWorkbook(workbook, 'EasyChair with row issues');

        assert.deepEqual(summary, {
            rows: 6, linksAdded: 1, duplicateLinks: 1,
            skipped: { blankRow: 1, missingSubmissionId: 1, missingPersonId: 1, unknownSubmission: 1, conflictingPersonNumber: 0, unresolvedParticipant: 0 }
        });
        assert.deepEqual(await getPapers(), [{
            external_submission_id: 20, title: 'Valid paper', submitted_at: null, last_updated_at: null
        }]);
        assert.deepEqual(await getAuthorLinks(), [
            { external_submission_id: 20, external_person_id: 12, first_name: 'Mina', author_order: 1, is_corresponding: true }
        ]);
    }));

    await t.test('missing submission headers produce an actionable error and no edition', () => withSyntheticWorkspace(async () => {
        const workbook = new ExcelJS.Workbook();
        workbook.addWorksheet('Submissions').addRows([['Submission #'], [42]]);

        await assert.rejects(importWorkbook(workbook, 'EasyChair without titles'), /title header in column B/i);
        assert.equal((await db.query('SELECT count(*)::int AS total FROM edition')).rows[0].total, 0);
    }));

    await t.test('an unknown workbook identifies the required sheet', () => withSyntheticWorkspace(async () => {
        const workbook = new ExcelJS.Workbook();
        workbook.addWorksheet('Data').addRows([['ID', 'Title'], [42, 'Paper']]);

        await assert.rejects(importWorkbook(workbook, 'Unknown layout'), /name the paper worksheet Submissions/i);
        assert.equal((await db.query('SELECT count(*)::int AS total FROM edition')).rows[0].total, 0);
    }));

    await t.test('a submissions sheet with zero usable paper rows gives correction instructions', () => withSyntheticWorkspace(async () => {
        const workbook = new ExcelJS.Workbook();
        workbook.addWorksheet('Submissions').addRows([['ID', 'Title'], ['wrong field', 'Paper']]);

        await assert.rejects(importWorkbook(workbook, 'Empty layout'), /positive integer submission number in column A/i);
        assert.equal((await db.query('SELECT count(*)::int AS total FROM edition')).rows[0].total, 0);
    }));

    await t.test('an unreadable workbook leaves no conference data', () => withSyntheticWorkspace(async () => {
        const file = join(directory, 'unreadable.xlsx');
        await writeFile(file, 'This file is not an XLSX workbook.');

        await assert.rejects(runImporter(file, { name: 'Unreadable EasyChair', year: 2026 }));
        const result = await db.query('SELECT id FROM conference_series');
        assert.deepEqual(result.rows, []);
    }));

    await t.test('a cancelled import leaves no conference data', () => withSyntheticWorkspace(async () => {
        const workbook = new ExcelJS.Workbook();
        workbook.addWorksheet('Submissions').addRows([['#', 'Title'], [1, 'Cancelled paper']]);
        const file = join(directory, 'cancelled.xlsx');
        await workbook.xlsx.writeFile(file);
        const controller = new AbortController();
        controller.abort();

        await assert.rejects(
            runImporter(file, { name: 'Cancelled import', year: 2026 }, undefined, { signal: controller.signal }),
            /cancelled/i
        );
        assert.equal((await db.query('SELECT count(*)::int AS total FROM edition')).rows[0].total, 0);
    }));

    await t.test('failed durable finalization rolls back the imported dataset', () => withSyntheticWorkspace(async () => {
        const workbook = new ExcelJS.Workbook();
        workbook.addWorksheet('Submissions').addRows([['#', 'Title'], [1, 'Atomic paper']]);
        const file = join(directory, 'atomic-finalization.xlsx');
        await workbook.xlsx.writeFile(file);

        await assert.rejects(runImporter(file, { name: 'Atomic import', year: 2026 }, undefined, {
            beforeCommit() { throw new Error('status write failed'); }
        }), /status write failed/);
        assert.equal((await db.query('SELECT count(*)::int AS total FROM edition')).rows[0].total, 0);
    }));
});
