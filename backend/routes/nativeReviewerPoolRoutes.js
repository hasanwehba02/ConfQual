const express = require('express');
const db = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');
const { trackTemplates } = require('../services/trackPolicy');
const { reviewLoad, canTakeMore } = require('../services/nativeReview');
const { uuid, conflictSql, withNativeChair } = require('../services/nativeAccess');
const { refuseTrackConflict } = require('../services/nativeDecisions');

const bids = ['want', 'can', 'avoid'];
const latestStatus = `(SELECT status FROM native_submission_revision WHERE submission_id = s.id ORDER BY version DESC LIMIT 1)`;

// Availability, capacity, expertise, and bids. Only the reviewer and unconflicted chairs see them.
function createNativeReviewerPoolRouter({ verifiedEmail, requireCreatorMfa }) {
    const router = express.Router();
    const protectedRoute = [requireCreatorMfa, (req, _res, next) => {
        req.verifiedEmail = verifiedEmail(req);
        if (!req.verifiedEmail) return next(new AppError('A verified email is required.', 403));
        next();
    }];

    async function withAppointment(req, callback) {
        const { draftId, track } = req.params;
        if (!uuid.test(draftId) || !Object.hasOwn(trackTemplates, track)) throw new NotFoundError('Reviewer appointment not found');
        return db.withTransaction(async client => {
            const { rows: [appointment] } = await client.query(`SELECT p.id FROM native_reviewer_appointment p
                JOIN conference_draft d ON d.id = p.draft_id
                JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
                WHERE p.draft_id = $1 AND p.track = $2 AND p.reviewer_id = $3 AND p.revoked_at IS NULL
                FOR UPDATE OF p`, [draftId, track, req.user.sub]);
            if (!appointment) throw new NotFoundError('Reviewer appointment not found');
            return callback(client, appointment.id);
        });
    }

    // Lowering capacity or becoming unavailable stops new assignments. Current ones stay with the reviewer.
    router.put('/native-reviewers/:draftId/profile/:track', ...protectedRoute, asyncHandler(async (req, res) => {
        const { available, capacity, expertise } = req.body ?? {};
        if (typeof available !== 'boolean' || !(capacity === null || (Number.isInteger(capacity) && capacity >= 0 && capacity <= 100)) ||
            typeof expertise !== 'string' || expertise.length > 1000 || expertise.includes('\0') || !expertise.isWellFormed()) {
            throw new ValidationError('Enter a capacity from 0 to 100 and at most 1000 characters of expertise.');
        }
        res.json(await withAppointment(req, async (client, id) => (await client.query(`UPDATE native_reviewer_appointment
            SET available = $2, capacity = $3, expertise = $4 WHERE id = $1 RETURNING available, capacity, expertise`,
        [id, available, capacity, expertise.trim()])).rows[0]));
    }));

    // Papers this reviewer may bid on: titles and abstracts only, never a paper they conflict with.
    // conflictSql covers the invited address too: a foreign key ties the appointment to an invitation this account accepted.
    const biddable = `FROM native_reviewer_appointment p
        JOIN native_review_bidding o ON (o.draft_id, o.track) = (p.draft_id, p.track)
        JOIN native_submission s ON (s.draft_id, s.track) = (p.draft_id, p.track)
        JOIN LATERAL (SELECT title, abstract, status FROM native_submission_revision
            WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true
        WHERE p.id = $1 AND r.status = 'submitted' AND NOT ${conflictSql('s')}`;

    router.get('/native-reviewers/:draftId/bids/:track', ...protectedRoute, asyncHandler(async (req, res) => {
        res.json(await withAppointment(req, async (client, id) => (await client.query(`SELECT s.id AS submission_id, r.title, r.abstract,
                (SELECT bid FROM native_review_bid b WHERE b.appointment_id = p.id AND b.submission_id = s.id) AS bid
            ${biddable} ORDER BY r.title, s.id`, [id, req.user.sub, req.verifiedEmail])).rows));
    }));

    router.put('/native-reviewers/:draftId/bids/:track/:submissionId', ...protectedRoute, asyncHandler(async (req, res) => {
        const { submissionId } = req.params;
        const bid = req.body?.bid;
        if (!uuid.test(submissionId)) throw new NotFoundError('Paper not found');
        if (!bids.includes(bid)) throw new ValidationError('Choose a bid.');
        await withAppointment(req, async (client, id) => {
            const { rowCount } = await client.query(`INSERT INTO native_review_bid (appointment_id, submission_id, bid)
                SELECT p.id, s.id, $5 ${biddable} AND s.id = $4
                ON CONFLICT (appointment_id, submission_id) DO UPDATE SET bid = EXCLUDED.bid`,
            [id, req.user.sub, req.verifiedEmail, submissionId, bid]);
            if (!rowCount) throw new NotFoundError('Paper not found');
        });
        res.status(204).end();
    }));

    router.route('/native-chair/:draftId/bidding/:track')
        .put(...protectedRoute, asyncHandler((req, res) => setBidding(req, res, true)))
        .delete(...protectedRoute, asyncHandler((req, res) => setBidding(req, res, false)));

    async function setBidding(req, res, open) {
        const { track } = req.params;
        if (!Object.hasOwn(trackTemplates, track)) throw new NotFoundError('Track not found');
        await withNativeChair(req, async (client, draftId) => {
            await refuseTrackConflict(client, req, draftId, track, 'open or close its bidding');
            await (open
                ? client.query('INSERT INTO native_review_bidding (draft_id, track, opened_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
                    [draftId, track, req.user.sub])
                : client.query('DELETE FROM native_review_bidding WHERE draft_id = $1 AND track = $2', [draftId, track]));
        });
        res.status(204).end();
    }

    // What a chair needs to choose reviewers for one paper. "papers" counts only assignments this
    // chair may see, and capacity itself is withheld, so neither reveals a paper hidden from them.
    router.get('/native-chair/:draftId/submissions/:submissionId/reviewer-options', ...protectedRoute, asyncHandler(async (req, res) => {
        const { submissionId } = req.params;
        if (!uuid.test(submissionId)) throw new NotFoundError('Submission unavailable.');
        res.json(await withNativeChair(req, async (client, draftId) => {
            const actor = [draftId, req.user.sub, req.verifiedEmail, submissionId];
            const { rows: [paper] } = await client.query(`SELECT s.track, EXISTS (SELECT 1 FROM native_review_bidding b
                    WHERE (b.draft_id, b.track) = (s.draft_id, s.track)) AS bidding_open
                FROM native_submission s WHERE s.id = $4 AND s.draft_id = $1 AND ${latestStatus} = 'submitted'
                    AND NOT ${conflictSql('s')}`, actor);
            if (!paper) throw new NotFoundError('Submission unavailable.');
            const { rows: reviewers } = await client.query(`SELECT p.id AS appointment_id, i.email, p.expertise,
                    ${canTakeMore} AS accepting, ${reviewLoad(`NOT ${conflictSql('held_paper')}`)} AS papers,
                    (SELECT bid FROM native_review_bid b WHERE b.appointment_id = p.id AND b.submission_id = $4) AS bid
                FROM native_reviewer_appointment p JOIN native_reviewer_invitation i ON i.id = p.invitation_id
                WHERE p.draft_id = $1 AND p.track = $5 AND p.revoked_at IS NULL ORDER BY i.email`, [...actor, paper.track]);
            const { rows: conflicts } = await client.query(`SELECT x.id, x.reason, x.raised_at, x.resolution, x.resolved_at,
                    (SELECT email FROM native_reviewer_invitation i WHERE i.draft_id = $1 AND i.accepted_by = x.reviewer_id
                        ORDER BY i.resolved_at DESC LIMIT 1) AS email
                FROM native_possible_conflict x WHERE x.submission_id = $2 ORDER BY x.raised_at`, [draftId, submissionId]);
            return { ...paper, reviewers, possible_conflicts: conflicts };
        }));
    }));

    router.post('/native-chair/:draftId/possible-conflicts/:conflictId/resolve', ...protectedRoute, asyncHandler(async (req, res) => {
        const { conflictId } = req.params;
        const { resolution } = req.body ?? {};
        if (!uuid.test(conflictId)) throw new NotFoundError('Possible conflict not found');
        if (!['confirmed', 'dismissed'].includes(resolution)) throw new ValidationError('Confirm or dismiss the possible conflict.');
        await withNativeChair(req, async (client, draftId) => {
            // The paper is locked first, as in every other change to its conflicts. Nobody decides on their own report.
            const { rows: [paper] } = await client.query(`SELECT s.id FROM native_submission s
                WHERE s.draft_id = $1 AND s.id = (SELECT submission_id FROM native_possible_conflict WHERE id = $4 AND reviewer_id <> $2)
                    AND NOT ${conflictSql('s')} FOR UPDATE OF s`, [draftId, req.user.sub, req.verifiedEmail, conflictId]);
            const { rows: [resolved] } = paper ? await client.query(`UPDATE native_possible_conflict
                SET resolution = $2, resolved_by = $3, resolved_at = clock_timestamp()
                WHERE id = $1 AND resolution IS NULL RETURNING reviewer_id`, [conflictId, resolution, req.user.sub]) : { rows: [] };
            if (!resolved) throw new NotFoundError('Possible conflict not found');
            if (resolution === 'confirmed') {
                await client.query('INSERT INTO native_submission_conflict (submission_id, account_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
                    [paper.id, resolved.reviewer_id]);
            }
        });
        res.status(204).end();
    }));

    return router;
}

module.exports = { createNativeReviewerPoolRouter };
