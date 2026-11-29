import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import db from '../config/database.js';
import appModule from '../app.js';
import jobs from '../services/sentimentJobs.js';
import engine from '../utils/sentimentEngine.js';

const { getSentimentStatus, requestSentiment } = jobs;
const primaryUnavailable = async () => { throw new Error('Test model unavailable'); };

function checkDisposableDatabase() {
    const url = new URL(process.env.DATABASE_URL);
    const local = url.hostname === '127.0.0.1' && url.port === '55439' && url.pathname === '/confqual_support_trial';
    const ci = process.env.GITHUB_ACTIONS === 'true' && url.hostname === 'localhost' && url.port === '5432' && url.pathname === '/confqual_test';
    assert.ok(local || ci, 'Sentiment integration tests require the designated disposable database');
}

async function fixture() {
    const { rows: [series] } = await db.query("INSERT INTO conference_series (name, acronym) VALUES ('Sentiment test', 'ST') RETURNING id");
    const { rows: [edition] } = await db.query('INSERT INTO edition (conference_id, year) VALUES ($1, 2026) RETURNING id', [series.id]);
    const { rows: [researcher] } = await db.query("INSERT INTO researcher (first_name, last_name) VALUES ('Local', 'Reviewer') RETURNING id");
    const { rows: [participant] } = await db.query('INSERT INTO participant (edition_id, researcher_id, external_person_id) VALUES ($1, $2, 1) RETURNING id',
        [edition.id, researcher.id]);
    const { rows: [paper] } = await db.query("INSERT INTO paper (edition_id, external_submission_id, title) VALUES ($1, 1, 'Local evaluation') RETURNING id", [edition.id]);
    await db.query(`INSERT INTO review (paper_id, participant_id, review_number, review_text, sentiment_score) VALUES
        ($1, $2, 1, 'The approach is flawed and the evidence is insufficient.', NULL),
        ($1, $2, 2, 'The reviewer cites references.', NULL),
        ($1, $2, 3, 'The method is strong.', 7.5),
        ($1, $2, 4, '', NULL)`, [paper.id, participant.id]);
    return { editionId: edition.id, paperId: paper.id };
}

test('local sentiment is scoped, preserves prior results, and retries without parallel jobs', {
    skip: process.env.CONFQUAL_RUN_DESTRUCTIVE_DB_TESTS !== 'true' && 'Requires a disposable migrated PostgreSQL database'
}, async () => {
    checkDisposableDatabase();
    const workspaceId = randomUUID();
    const otherWorkspaceId = randomUUID();
    await db.query("INSERT INTO workspace (id, name) VALUES ($1, 'Sentiment tests'), ($2, 'Other sentiment tests')",
        [workspaceId, otherWorkspaceId]);
    const scoped = callback => db.withWorkspace(workspaceId, callback);
    let server;
    try {
        const { editionId, paperId } = await scoped(fixture);
        const app = appModule.createApp({
            authMiddleware(req, _res, next) {
                req.user = { sub: 'sentiment-test-user', app_metadata: { confqual_access_approved: true } };
                req.authUser = { id: req.user.sub, app_metadata: req.user.app_metadata };
                next();
            },
            workspaceMiddleware(req, _res, next) {
                req.workspaceId = req.get('x-test-workspace') === 'other' ? otherWorkspaceId : workspaceId;
                req.workspaceRole = req.get('x-test-role') || 'chair';
                db.withWorkspace(req.workspaceId, next);
            },
            privilegedMfaMiddleware(_req, _res, next) { next(); }
        });
        server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const url = `http://127.0.0.1:${server.address().port}/api/analytics/local-sentiment`;
        const call = (suffix = '', options) => fetch(`${url}${suffix}?conferenceId=${editionId}`, options);
        const getRows = () => scoped(async () => (await db.query(`
            SELECT sentiment_score, sentiment_method, sentiment_version
            FROM review WHERE paper_id = $1 ORDER BY review_number`, [paperId])).rows);
        const waitForStatus = async expected => {
            for (let i = 0; i < 50; i++) {
                const state = await scoped(() => getSentimentStatus(editionId));
                if (state.status === expected) return state;
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            assert.fail(`Expected sentiment job status ${expected}`);
        };

        const initial = await (await call()).json();
        assert.equal(initial.enabled, true);
        assert.equal(initial.status, 'idle');
        assert.deepEqual(await (await call('', { headers: { 'x-test-role': 'viewer' } })).json(), { permitted: false });
        assert.equal((await call('/retry', { method: 'POST', headers: { 'x-test-role': 'viewer' } })).status, 403);
        assert.equal((await call('', { headers: { 'x-test-workspace': 'other' } })).status, 404);

        const { promise, resolve } = Promise.withResolvers();
        let processed = 0;
        const scoreBatch = async texts => {
            processed++;
            await promise;
            return engine.scoreSentimentBatch(texts, { primary: primaryUnavailable, rulesOnly: false });
        };
        try {
            const status = await scoped(() => requestSentiment(editionId, { scoreBatch }));
            assert.equal(status.status, 'running');
            const duplicate = await call('/retry', { method: 'POST' });
            assert.equal(duplicate.status, 202);
            assert.equal((await duplicate.json()).status, 'running');
        } finally { resolve(); }
        const fallback = await waitForStatus('fallback');
        assert.equal(processed, 1);
        assert.equal(fallback.fallback_reviews, 2);
        assert.equal(fallback.abstained, 1);
        const original = await getRows();
        assert.deepEqual(original.map(row => [row.sentiment_score, row.sentiment_method]), [
            ['-4.00', 'rules_fallback'], [null, 'rules_fallback'], ['7.50', null], [null, null]
        ]);
        assert.ok(original[0].sentiment_version);

        await scoped(() => requestSentiment(editionId, {
            retry: true,
            scoreBatch: texts => engine.scoreSentimentBatch(texts, {
                primary: primaryUnavailable, fallback: () => { throw new Error('Test rule failure'); }, rulesOnly: false
            })
        }));
        await waitForStatus('error');
        assert.deepEqual(await getRows(), original);

        await scoped(() => requestSentiment(editionId, {
            retry: true, scoreBatch: texts => engine.scoreSentimentBatch(texts, {
                primary: async () => async batch => batch.map(() => ({ label: 'NEGATIVE', score: 0.9 })), rulesOnly: false
            })
        }));
        await waitForStatus('done');
        const repaired = await getRows();
        assert.equal(repaired[0].sentiment_score, '-9.00');
        assert.equal(repaired[0].sentiment_method, 'minilm');
        assert.match(repaired[0].sentiment_version, /^q8-/);
        assert.deepEqual(repaired.slice(2), original.slice(2));

        const disabled = await call('', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false }) });
        assert.equal(disabled.status, 200);
        assert.equal((await disabled.json()).enabled, false);
        assert.equal((await (await call('/retry', { method: 'POST' })).json()).status, 'idle');
        assert.deepEqual(await getRows(), repaired);
    } finally {
        if (server) await new Promise(resolve => server.close(resolve));
        await db.query('DELETE FROM workspace WHERE id = ANY($1::uuid[])', [[workspaceId, otherWorkspaceId]]);
        await db.end();
    }
});
