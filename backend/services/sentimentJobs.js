const { randomUUID } = require('node:crypto');
const db = require('../config/database');
const { NotFoundError } = require('../utils/appError');
const dashboardCache = require('../utils/dashboardCache');
const { scoreSentimentBatch } = require('../utils/sentimentEngine');

const BATCH_SIZE = 64;
const EXPIRED = "updated_at < now() - interval '15 minutes'";
let worker = Promise.resolve();

async function getSentimentStatus(editionId) {
    const { rows: [row] } = await db.query(`
        SELECT COALESCE(s.enabled, true) AS enabled,
               CASE WHEN s.status = 'running' AND s.${EXPIRED} THEN 'interrupted'
                    ELSE COALESCE(s.status, 'idle') END AS status,
               s.updated_at, COALESCE(s.reviewed, 0) AS reviewed, COALESCE(s.abstained, 0) AS abstained,
               (SELECT count(*)::int FROM review rv JOIN paper p ON p.id = rv.paper_id
                WHERE p.edition_id = e.id AND rv.sentiment_method = 'rules_fallback'
                  AND NOT p.is_deleted AND NOT rv.is_superseded) AS fallback_reviews
        FROM edition e LEFT JOIN edition_sentiment s ON s.workspace_id = e.workspace_id AND s.edition_id = e.id
        WHERE e.id = $1`, [editionId]);
    if (!row) throw new NotFoundError('Conference edition not found');
    return row;
}

async function setSentimentEnabled(editionId, enabled) {
    const { rowCount } = await db.query(`
        INSERT INTO edition_sentiment (workspace_id, edition_id, enabled)
        SELECT workspace_id, id, $2 FROM edition WHERE id = $1
        ON CONFLICT (workspace_id, edition_id) DO UPDATE
        SET enabled = excluded.enabled,
            status = CASE WHEN excluded.enabled THEN edition_sentiment.status ELSE 'idle' END,
            run_id = CASE WHEN excluded.enabled THEN edition_sentiment.run_id END,
            updated_at = CASE WHEN excluded.enabled AND edition_sentiment.enabled THEN edition_sentiment.updated_at ELSE now() END`,
    [editionId, enabled]);
    if (!rowCount) throw new NotFoundError('Conference edition not found');
    dashboardCache.del(editionId);
    return getSentimentStatus(editionId);
}

async function renew(editionId, runId) {
    const { rowCount } = await db.query(`
        UPDATE edition_sentiment SET updated_at = now() WHERE edition_id = $1 AND run_id = $2`, [editionId, runId]);
    return rowCount > 0;
}

async function evaluateReviews(editionId, runId, retry, scoreBatch) {
    const batches = [];
    let lastId = 0;
    let reviewed = 0;
    let abstained = 0;
    let usedFallback = false;
    for (;;) {
        if (!await renew(editionId, runId)) return;
        const { rows } = await db.query(`
            SELECT rv.id, left(rv.review_text, 16384) AS review_text
            FROM review rv JOIN paper p ON p.id = rv.paper_id
            WHERE p.edition_id = $1 AND rv.id > $2 AND NOT p.is_deleted AND NOT rv.is_superseded
              AND rv.review_text ~ '[^[:space:]]'
              AND ((rv.sentiment_method IS NULL AND COALESCE(rv.sentiment_score, 0) = 0)
                   OR ($3 AND rv.sentiment_method IN ('rules', 'rules_fallback')))
            ORDER BY rv.id LIMIT $4`, [editionId, lastId, retry, BATCH_SIZE]);
        if (!rows.length) break;
        lastId = rows.at(-1).id;
        const { method, version, scores } = await scoreBatch(rows.map(row => row.review_text));
        if (!method) continue;
        usedFallback ||= method === 'rules_fallback';
        const newResults = rows.map((row, i) => ({ id: row.id, score: scores[i] }));
        reviewed += newResults.length;
        abstained += newResults.filter(result => result.score == null).length;
        batches.push({ newResults, method, version });
    }

    await db.withTransaction(async () => {
        // Same first lock as deleteEdition, so that the two wait for each other and never deadlock.
        await db.query('SELECT 1 FROM edition WHERE id = $1 FOR KEY SHARE', [editionId]);
        const status = usedFallback ? 'fallback' : 'done';
        const { rowCount } = await db.query(`
            UPDATE edition_sentiment SET status = $3, run_id = NULL, reviewed = $4, abstained = $5, updated_at = now()
            WHERE edition_id = $1 AND run_id = $2`, [editionId, runId, status, reviewed, abstained]);
        if (!rowCount) return;
        for (const { newResults, method, version } of batches) {
            await db.query(`
                UPDATE review AS rv SET sentiment_score = source.score, sentiment_method = $3, sentiment_version = $4
                FROM unnest($1::int[], $2::numeric[]) AS source(id, score)
                WHERE rv.id = source.id AND (source.score IS NOT NULL OR rv.sentiment_score IS NULL OR rv.sentiment_score = 0)`,
            [newResults.map(result => result.id), newResults.map(result => result.score), method, version]);
        }
    });
    dashboardCache.del(editionId);
}

async function requestSentiment(editionId, { retry = false, scoreBatch = scoreSentimentBatch } = {}) {
    const workspaceId = db.getWorkspaceId();
    if (!workspaceId) throw new NotFoundError('Conference edition not found');
    const runId = randomUUID();
    const { rowCount } = await db.query(`
        INSERT INTO edition_sentiment (workspace_id, edition_id, status, run_id)
        SELECT workspace_id, id, 'running', $2 FROM edition WHERE id = $1
        ON CONFLICT (workspace_id, edition_id) DO UPDATE SET status = 'running', run_id = excluded.run_id, updated_at = now()
        WHERE edition_sentiment.enabled AND (edition_sentiment.status <> 'running' OR edition_sentiment.${EXPIRED})`,
    [editionId, runId]);
    if (rowCount) {
        worker = worker.then(() => db.withWorkspace(workspaceId, async () => {
            try {
                await evaluateReviews(editionId, runId, retry, scoreBatch);
            } catch {
                await db.query(`
                    UPDATE edition_sentiment SET status = 'error', run_id = NULL, updated_at = now()
                    WHERE edition_id = $1 AND run_id = $2`, [editionId, runId]);
            }
        })).catch(() => console.warn('Could not record the local sentiment job result'));
    }
    return getSentimentStatus(editionId);
}

function scheduleImportedSentiment(workspaceId, editionId) {
    if (!workspaceId || !editionId) return;
    setImmediate(() => {
        db.withWorkspace(workspaceId, () => requestSentiment(editionId))
            .catch(() => console.warn('Could not start local sentiment analysis'));
    });
}

module.exports = { getSentimentStatus, requestSentiment, setSentimentEnabled, scheduleImportedSentiment };
