const express = require('express');
const db = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');
const { trackTemplates } = require('../services/trackPolicy');
const { uuid, conflictSql, withNativeChair } = require('../services/nativeAccess');
const { text, readVersioned } = require('../services/requestFields');
const { ownReviewPendingSql, lockChairPaper, openChairPaper, readReviews, prepareRelease, queueNotifications } = require('../services/nativeDecisions');

const batchLimit = 100;

function readDecision(body) {
    const { requestId, version } = readVersioned(body);
    if (!['accept', 'reject'].includes(body.outcome)) throw new ValidationError('Choose accept or reject.');
    return {
        requestId,
        version,
        outcome: body.outcome,
        rationale: text(body.rationale, 10000, 'Give a rationale of up to 10,000 characters.', true),
        message: text(body.message, 10000, 'Keep the message to authors under 10,000 characters.')
    };
}

// Validates a batch of papers. Each one may appear once.
function readBatch(items, id) {
    if (!Array.isArray(items) || !items.length || items.length > batchLimit ||
        items.some(item => typeof id(item) !== 'string' || !uuid.test(id(item))) ||
        new Set(items.map(item => id(item).toLowerCase())).size !== items.length) {
        throw new ValidationError(`Select between 1 and ${batchLimit} different papers.`);
    }
    return items;
}

function createNativeDecisionRouter({ verifiedEmail, requireCreatorMfa }) {
    const router = express.Router();
    const verifiedRoute = (req, _res, next) => {
        req.verifiedEmail = verifiedEmail(req);
        if (!req.verifiedEmail) return next(new AppError('A verified email is required.', 403));
        next();
    };
    const chairRoute = [requireCreatorMfa, verifiedRoute];
    const decisions = '/native-chair/:draftId/decisions';

    async function readVersions(client, submissionId) {
        const { rows } = await client.query(`SELECT d.version, d.outcome, d.rationale, d.message_to_authors, d.submission_version,
                d.decided_at, x.released_at, CASE WHEN d.decided_by = c.lead_user_id THEN 'Lead chair' ELSE (
                    SELECT i.email FROM native_chair_invitation i WHERE i.draft_id = s.draft_id AND i.accepted_by = d.decided_by
                    ORDER BY i.resolved_at DESC LIMIT 1) END AS decided_by
            FROM native_decision d JOIN native_submission s ON s.id = d.submission_id
            JOIN conference_draft c ON c.id = s.draft_id
            LEFT JOIN native_decision_release x ON (x.submission_id, x.decision_version) = (d.submission_id, d.version)
            WHERE d.submission_id = $1 ORDER BY d.version DESC`, [submissionId]);
        return rows;
    }

    router.get(decisions, ...chairRoute, asyncHandler(async (req, res) => {
        const page = req.query.page === undefined ? 1 : Number(req.query.page);
        if (!Number.isInteger(page) || page < 1 || page > 10000) throw new ValidationError('Invalid page.');
        const rows = await withNativeChair(req, async (client, draftId) => (await client.query(`SELECT s.id, s.track, r.title,
                ${ownReviewPendingSql} AS own_review_pending, COALESCE(v.reviews, 0) AS reviews, d.version, d.outcome,
                d.submission_version IS DISTINCT FROM r.version AND d.version IS NOT NULL AS paper_changed,
                (SELECT max(x.decision_version) FROM native_decision_release x WHERE x.submission_id = s.id) AS released_version
            FROM native_submission s
            JOIN LATERAL (SELECT version, title, status FROM native_submission_revision
                WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true
            LEFT JOIN LATERAL (SELECT version, outcome, submission_version FROM native_decision
                WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) d ON true
            LEFT JOIN (SELECT w.submission_id, count(*)::int AS reviews FROM native_submitted_review w
                JOIN native_review_assignment a ON a.id = w.assignment_id
                JOIN native_reviewer_appointment p ON p.id = a.appointment_id
                WHERE w.draft_id = $1 AND a.revoked_at IS NULL AND p.revoked_at IS NULL GROUP BY w.submission_id) v ON v.submission_id = s.id
            WHERE s.draft_id = $1 AND r.status = 'submitted' AND NOT ${conflictSql('s')}
            ORDER BY r.title, s.id LIMIT 100 OFFSET $4`,
        [draftId, req.user.sub, req.verifiedEmail, (page - 1) * 100])).rows);
        res.json(rows.map(row => row.own_review_pending
            ? { id: row.id, track: row.track, title: row.title, own_review_pending: true } : row));
    }));

    router.get(`${decisions}/:submissionId`, ...chairRoute, asyncHandler(async (req, res) => {
        res.json(await withNativeChair(req, async client => {
            const { id, track, version, title } = await openChairPaper(client, req);
            return { id, track, version, title, reviews: await readReviews(client, id), decisions: await readVersions(client, id) };
        }));
    }));

    router.post(`${decisions}/:submissionId`, ...chairRoute, asyncHandler(async (req, res) => {
        const request = readDecision(req.body);
        const { created, decision } = await withNativeChair(req, async client => {
            const paper = await openChairPaper(client, req);
            const { rows: [existing] } = await client.query(`SELECT version, decided_by = $3 AND outcome = $4
                    AND rationale = $5 AND message_to_authors = $6 AND version = $7 AS same
                FROM native_decision WHERE submission_id = $1 AND request_id = $2`,
            [paper.id, request.requestId, req.user.sub, request.outcome, request.rationale, request.message, request.version + 1]);
            if (existing && !existing.same) throw new AppError('This request ID was already used for a different decision.', 409);
            if (!existing) {
                const { rows: [{ version }] } = await client.query(
                    'SELECT COALESCE(max(version), 0) AS version FROM native_decision WHERE submission_id = $1', [paper.id]);
                if (version !== request.version) {
                    throw new AppError('Another decision was recorded for this paper. Reload it before recording yours.', 409);
                }
                await client.query(`INSERT INTO native_decision (submission_id, version, request_id, outcome, rationale,
                        message_to_authors, decided_by, submission_version, decided_email) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
                [paper.id, version + 1, request.requestId, request.outcome, request.rationale, request.message,
                    req.user.sub, paper.version, req.verifiedEmail]);
            }
            const versions = await readVersions(client, paper.id);
            return { created: !existing, decision: versions.find(row => row.version === request.version + 1) };
        });
        res.status(created ? 201 : 200).json(decision);
    }));

    // Runs one paper of a batch in its own transaction, so one failure cannot undo the others.
    async function eachPaper(req, submissionIds, task) {
        await withNativeChair(req, async () => {});
        const results = [];
        for (const submissionId of submissionIds) {
            try {
                results.push(await withNativeChair(req, async client =>
                    task(client, await lockChairPaper(client, req, submissionId))));
            } catch (error) {
                if (!(error instanceof AppError)) console.error('Decision batch item failed:', error.code || error.name);
                results.push({ submissionId, status: error instanceof AppError ? 'unavailable' : 'failed' });
            }
        }
        return results;
    }

    router.post('/native-chair/:draftId/decision-preview', ...chairRoute, asyncHandler(async (req, res) => {
        const ids = readBatch(req.body?.submissionIds, id => id);
        res.json(await eachPaper(req, ids, prepareRelease));
    }));

    router.post('/native-chair/:draftId/decision-releases', ...chairRoute, asyncHandler(async (req, res) => {
        const papers = readBatch(req.body?.papers, paper => paper?.submissionId);
        if (papers.some(paper => !Number.isInteger(paper.version) || paper.version < 1 || paper.version > 2147483647 ||
            !/^[0-9a-f]{64}$/.test(paper.contentHash))) {
            throw new ValidationError('Preview each paper before releasing it.');
        }
        const requested = new Map(papers.map(paper => [paper.submissionId.toLowerCase(), paper]));
        res.json(await eachPaper(req, papers.map(paper => paper.submissionId), async (client, paper) => {
            const { version, contentHash } = requested.get(paper.id);
            const { rowCount: released } = await client.query(`SELECT 1 FROM native_decision_release
                WHERE submission_id = $1 AND decision_version = $2`, [paper.id, version]);
            if (released) return { submissionId: paper.id, title: paper.title, status: 'already_released', version };
            const prepared = await prepareRelease(client, paper);
            const result = { submissionId: paper.id, title: paper.title, status: prepared.status, version };
            if (!['ready', 'already_released'].includes(prepared.status)) return result;
            if (prepared.version !== version || prepared.contentHash !== contentHash) return { ...result, status: 'changed' };
            await client.query(`INSERT INTO native_decision_release (submission_id, decision_version, released_by, content)
                VALUES ($1, $2, $3, $4)`, [paper.id, version, req.user.sub, prepared.content]);
            await queueNotifications(client, paper.id, version, prepared.notification);
            return { ...result, status: 'released' };
        }));
    }));

    router.get('/native-author/:draftId/tracks/:track/submissions/:submissionId/decision', verifiedRoute, asyncHandler(async (req, res) => {
        const { draftId, track, submissionId } = req.params;
        if (!uuid.test(draftId) || !Object.hasOwn(trackTemplates, track) || !uuid.test(submissionId)) {
            throw new NotFoundError('Submission not found');
        }
        const { rows: [row] } = await db.query(`SELECT x.released_at, x.content FROM native_submission s
            LEFT JOIN LATERAL (SELECT released_at, content FROM native_decision_release
                WHERE submission_id = s.id AND content IS NOT NULL ORDER BY decision_version DESC LIMIT 1) x ON true
            WHERE s.id = $1 AND s.draft_id = $2 AND s.track = $3 AND (s.author_id = $4 OR EXISTS (
                SELECT 1 FROM native_submission_coauthor c WHERE c.submission_id = s.id AND c.account_id = $4))`,
        [submissionId, draftId, track, req.user.sub]);
        if (!row) throw new NotFoundError('Submission not found');
        res.json(row);
    }));

    return router;
}

module.exports = { createNativeDecisionRouter };
