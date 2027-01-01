import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { createSlots, limitUploads } from '../utils/slots.js';
import helpers from '../repositories/analytics/helpers.js';
import { skip, startConference } from './nativeOperationsFixture.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));

test('hidden names cover every name a query returns, also those used in alerts', () => {
    const [row] = helpers.maskNames([{ reviewer_id: 7, reviewer_first_name: 'Real', reviewer_last_name: 'Person', reviewer_name: 'Real Person', reviewer_email: 'real@example.test' }],
        { is_anonymized: true, anonymization_prefix: 'C' }, 'reviewer_id');
    assert.ok(!/Real|Person|real@/.test(JSON.stringify(row)), JSON.stringify(row));
    assert.equal(row.reviewer_first_name, 'C_Reviewer_7');
});

test('slots run a few tasks, queue some, refuse the rest, and recover from errors', async () => {
    const inSlot = createSlots({ limit: 2, waiting: 1 });
    const finish = [];
    let running = 0;
    const task = () => new Promise((resolve, reject) => { running += 1; finish.push({ resolve, reject }); }).finally(() => { running -= 1; });
    const first = inSlot(task);
    const second = inSlot(task);
    const third = inSlot(task);
    await assert.rejects(inSlot(task), { statusCode: 503 });
    await tick();
    assert.equal(running, 2);
    finish[0].reject(new Error('broken'));
    await assert.rejects(first, /broken/);
    await tick();
    assert.equal(running, 2, 'the waiting task took the slot');
    finish[1].resolve();
    finish[2].resolve();
    await Promise.all([second, third]);
    assert.equal(await inSlot(async () => 'free again'), 'free again');
});

test('uploads are limited for one account and for the whole server', () => {
    const limit = limitUploads({ account: 2, total: 3 });
    const start = sub => {
        const res = new EventEmitter();
        let refused;
        limit({ user: { sub } }, res, error => { refused = error; });
        return refused ? refused.statusCode : res;
    };
    const one = start('a');
    start('a');
    assert.equal(start('a'), 503);
    start('b');
    assert.equal(start('c'), 503);
    one.emit('close');
    assert.ok(start('c') instanceof EventEmitter);
});

test('a request cannot switch hidden names off, and an import cannot enter a conference run here', { skip }, async t => {
    const { db, draft, workspace } = await startConference(t);
    const scoped = callback => new Promise((resolve, reject) => db.withWorkspace(workspace, () => callback().then(resolve, reject)));
    await assert.rejects(async () => db.withWorkspace(null, async () => {}), /workspace is required/);

    const { default: controller } = await import('../controllers/analyticsController.js');
    const { default: service } = await import('../services/analyticsService.js');
    let received;
    t.mock.method(service, 'getReviewers', async options => { received = options; return []; });
    await scoped(() => new Promise((resolve, reject) => controller.getReviewers(
        { query: { settings: '1', modes: ['x'], sortBy: 'name', filter_no_comments: '1' } }, { json: resolve }, reject)));
    assert.deepEqual(Object.keys(received).sort(), ['editionId', 'filter_no_comments', 'sortBy']);

    const { default: importConference } = await import('../importer/importers/conferenceImporter.js');
    const { default: reader } = await import('../importer/workbookReader.js');
    const { rows: [conference] } = await db.query('SELECT name, year FROM conference_publication WHERE draft_id = $1', [draft]);
    const { rows: [series] } = await db.query('INSERT INTO conference_series (workspace_id, name) VALUES ($1, $2) RETURNING id', [workspace, conference.name]);
    await db.query('INSERT INTO edition (workspace_id, conference_id, year, native_draft_id) VALUES ($1, $2, $3, $4)', [workspace, series.id, conference.year, draft]);
    await assert.rejects(scoped(() => reader.runWithFileContext(null, () => importConference({ name: conference.name, year: conference.year }), new ExcelJS.Workbook())), /conference run in ConfQual/);
});
