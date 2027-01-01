import test, { after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import db from '../config/database.js';
import editionRepository from '../repositories/editionRepository.js';
import jobs from '../services/sentimentJobs.js';

const options = { skip: !process.env.DATABASE_URL };
const workspace = randomUUID();
const root = new AsyncResource('test');
const outside = callback => root.runInAsyncScope(callback);
let edition;
let reviews;

beforeEach(async () => {
    if (options.skip) return;
    await db.query("INSERT INTO workspace (id, name) VALUES ($1, 'Synthetic deletion test')", [workspace]);
    await db.withWorkspace(workspace, async () => {
        const one = async (sql, values) => (await db.query(`${sql} RETURNING id`, values)).rows[0].id;
        const series = await one("INSERT INTO conference_series (name) VALUES ('Deletion test')");
        edition = await one('INSERT INTO edition (conference_id, year) VALUES ($1, 2027)', [series]);
        const researcher = await one("INSERT INTO researcher (first_name, last_name) VALUES ('Ada', 'Person')");
        const participant = await one('INSERT INTO participant (researcher_id, edition_id) VALUES ($1, $2)', [researcher, edition]);
        reviews = [];
        for (const number of [1, 2]) {
            const paper = await one("INSERT INTO paper (edition_id, external_submission_id, title) VALUES ($1, $2, 'Synthetic')", [edition, number]);
            reviews.push(await one("INSERT INTO review (paper_id, participant_id, review_text) VALUES ($1, $2, 'Synthetic text')", [paper, participant]));
        }
    });
});
afterEach(async () => {
    if (!options.skip) await db.query('DELETE FROM workspace WHERE id = $1', [workspace]);
});
after(() => db.end());

test('scoring waits for a deletion that already started', options, async () => {
    let deletion;
    let finished;
    const scoreBatch = async texts => {
        let deleting;
        const locked = new Promise(resolve => { deleting = resolve; });
        deletion = db.withWorkspace(workspace, () => db.withTransaction(async client => {
            await client.query('SELECT 1 FROM edition WHERE id = $1 FOR UPDATE', [edition]);
            await client.query('DELETE FROM review WHERE id = $1', [reviews[1]]);
            deleting();
            await wait(400);
            await client.query('DELETE FROM review WHERE id = $1', [reviews[0]]);
            await client.query('DELETE FROM edition WHERE id = $1', [edition]);
        }));
        finished = deletion.then(() => 'deleted', error => error.code);
        await locked;
        return { method: 'rules', version: 'test', scores: texts.map(() => 1) };
    };
    // A deadlock is resolved by stopping either side, so look at the counter too.
    const deadlocks = async () => {
        await db.query('SELECT pg_stat_force_next_flush()');
        return Number((await db.query('SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()')).rows[0].deadlocks);
    };
    const before = await deadlocks();
    await db.withWorkspace(workspace, () => jobs.requestSentiment(edition, { scoreBatch }));
    while (!finished) await wait(20);
    assert.equal(await finished, 'deleted');
    await wait(1200);
    assert.equal(await deadlocks(), before);
});

test('a deletion waits for scoring that already started, before it locks any paper or review', options, async () => {
    let deletion;
    await db.withWorkspace(workspace, () => db.withTransaction(async client => {
        await client.query('SELECT 1 FROM edition WHERE id = $1 FOR KEY SHARE', [edition]);
        // Outside this transaction's scope, so that it gets its own connection.
        deletion = new Promise((resolve, reject) => outside(() => db.withWorkspace(workspace, () => editionRepository.deleteEdition(edition)).then(resolve, reject)));
        await wait(400);
        await client.query("SET LOCAL lock_timeout = '1s'");
        await client.query('UPDATE review SET sentiment_score = 1 WHERE id = ANY ($1::int[])', [reviews]);
    }));
    assert.equal(await deletion, true);
});
