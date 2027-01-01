const express = require('express');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');
const { trackTemplates } = require('../services/trackPolicy');
const { uuid, personalConflictSql, importBlockSql, importPendingSql, conflictPairsSql, withNativeChair, requireAssignable } = require('../services/nativeAccess');
const { couldReadReviewsSql, ownReviewPending } = require('../services/nativeDecisions');
const { suggestAssignments } = require('../services/reviewerSuggestions');

const submitted = `(SELECT h.status FROM native_submission_revision h WHERE h.submission_id = s.id ORDER BY h.version DESC LIMIT 1) = 'submitted'`;
// Every address the reviewer accepted an invitation with counts, as in the manual assignment, and a
// possible conflict they reported blocks until a chair decides on it.
const reviewerConflict = `(${couldReadReviewsSql('s.id', 'p.reviewer_id')} OR EXISTS (SELECT 1 FROM native_possible_conflict q
    WHERE q.submission_id = s.id AND q.reviewer_id = p.reviewer_id AND q.resolution IS NULL) OR ${personalConflictSql('s', 'p.reviewer_id', 'NULL')})`;
const loadSql = (only = 'true') => `(SELECT count(*)::int FROM native_review_assignment a JOIN native_submission s ON s.id = a.submission_id
    WHERE a.appointment_id = p.id AND a.revoked_at IS NULL AND ${submitted} AND ${only})`;

// Assignment assistance (P6-06). Nothing is assigned until a chair confirms a list.
function createNativeSuggestionRouter({ verifiedEmail, requireCreatorMfa }) {
    const router = express.Router();
    const chairRoute = [requireCreatorMfa, (req, _res, next) => {
        req.verifiedEmail = verifiedEmail(req);
        next(req.verifiedEmail ? undefined : new AppError('A verified email is required.', 403));
    }];
    const path = '/native-chair/:draftId/reviewers/:track/suggestions';

    // A reviewer's workload could show a chair who reviews a paper they have a conflict with.
    const withTrack = (req, callback, options) => withNativeChair(req, async (client, draftId) => {
        const { track } = req.params;
        if (!Object.hasOwn(trackTemplates, track)) throw new NotFoundError('Track not found');
        const { rowCount } = await client.query(`SELECT 1 FROM native_submission s WHERE s.draft_id = $1 AND s.track = $4 AND ${submitted}
            AND ${personalConflictSql('s')} LIMIT 1`, [draftId, req.user.sub, req.verifiedEmail, track]);
        if (rowCount) throw new AppError('You cannot use suggestions on this track because you have, or may have, a conflict of interest on it. Ask another chair, or assign reviewers one at a time.', 403);
        return callback(client, draftId, track);
    }, options);
    function readCount(value, label) {
        if (!Number.isInteger(value) || value < 1 || value > 100) throw new ValidationError(`Enter ${label} from 1 to 100.`);
        return value;
    }

    router.post(path, ...chairRoute, asyncHandler(async (req, res) => {
        const perPaper = readCount(req.body?.reviewersPerPaper, 'reviewers per paper');
        const maxLoad = readCount(req.body?.maxPerReviewer, 'papers per reviewer');
        res.json(await withTrack(req, async (client, draftId, track) => {
            const { rows: papers } = await client.query(`SELECT s.id, r.title, ARRAY(SELECT a.appointment_id::text FROM native_review_assignment a
                    JOIN native_reviewer_appointment p ON p.id = a.appointment_id
                    WHERE a.submission_id = s.id AND a.revoked_at IS NULL AND p.revoked_at IS NULL) AS assigned,
                    ${importBlockSql('s')} OR ${importPendingSql('s')} AS on_hold
                FROM native_submission s JOIN LATERAL (SELECT title FROM native_submission_revision WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true
                WHERE s.draft_id = $1 AND s.track = $2 AND ${submitted}
                    -- Leaving out a decided paper would tell a chair who still has to review it.
                    AND (${ownReviewPending('$3')} OR NOT EXISTS (SELECT 1 FROM native_released_decision x WHERE x.submission_id = s.id))`, [draftId, track, req.user.sub]);
            const open = papers.filter(paper => !paper.on_hold);
            const { rows: reviewers } = await client.query(`SELECT p.id, i.email, p.capacity, p.expertise, ${loadSql()} AS load, ${loadSql(importBlockSql('s'))} AS hidden FROM native_reviewer_appointment p
                JOIN native_reviewer_invitation i ON i.id = p.invitation_id WHERE p.draft_id = $1 AND p.track = $2 AND p.revoked_at IS NULL AND p.available`, [draftId, track]);
            const ids = open.map(paper => paper.id);
            // reviewerConflict for all pairs at once. Confirming the list tests each chosen pair again.
            const { rows: conflicts } = await client.query(`SELECT submission_id || ':' || appointment_id AS pair FROM (${conflictPairsSql}
                    UNION SELECT q.submission_id, p.id FROM native_possible_conflict q JOIN native_reviewer_appointment p ON p.reviewer_id = q.reviewer_id
                        WHERE q.submission_id = ANY ($1::uuid[]) AND q.resolution IS NULL
                    UNION SELECT s.id, p.id FROM native_reviewer_appointment p JOIN conference_draft d ON d.id = p.draft_id
                        JOIN native_submission s ON s.id = ANY ($1::uuid[]) AND (s.draft_id, s.track) = (p.draft_id, p.track)
                        WHERE p.revoked_at IS NULL AND (d.lead_user_id = p.reviewer_id OR p.reviewer_id IN (
                            SELECT accepted_by FROM native_chair_invitation WHERE draft_id = d.id)) AND ${couldReadReviewsSql('s.id', 'p.reviewer_id')}) x`, [ids]);
            const { suggestions, unmet } = suggestAssignments({ papers: open, reviewers, conflicts: new Set(conflicts.map(row => row.pair)), perPaper, maxLoad });
            // Shown to the chair, not used for the ranking. Only for the suggested pairs: a large track has many bids.
            const { rows: bids } = await client.query(`SELECT b.submission_id || ':' || b.appointment_id AS pair, b.bid FROM unnest($1::uuid[], $2::uuid[]) pair(submission_id, appointment_id)
                JOIN native_review_bid b USING (submission_id, appointment_id)`, [suggestions.map(row => row.submission_id), suggestions.map(row => row.appointment_id)]);
            const bidOf = new Map(bids.map(row => [row.pair, row.bid]));
            return { suggestions: suggestions.map(row => ({ ...row, bid: bidOf.get(`${row.submission_id}:${row.appointment_id}`) ?? null })),
                unmet, on_hold: papers.length - open.length };
        }));
    }));

    // Checks every pair again, because anything may have changed since the preview. All or nothing.
    router.post(`${path}/apply`, ...chairRoute, asyncHandler(async (req, res) => {
        const maxLoad = readCount(req.body?.maxPerReviewer, 'papers per reviewer');
        const pairs = req.body?.assignments;
        if (!Array.isArray(pairs) || !pairs.length || pairs.length > 1000 ||
            pairs.some(pair => !uuid.test(pair?.submissionId ?? '') || !uuid.test(pair?.appointmentId ?? ''))) {
            throw new ValidationError('Choose between 1 and 1000 suggestions.');
        }
        const papers = pairs.map(pair => pair.submissionId);
        const appointments = pairs.map(pair => pair.appointmentId);
        res.status(201).json(await withTrack(req, async (client, draftId, track) => {
            // The same lock order as a manual assignment: papers, then appointments.
            await requireAssignable(client, req, papers);
            await client.query('SELECT 1 FROM native_reviewer_appointment WHERE id = ANY($1::uuid[]) AND draft_id = $2 ORDER BY id FOR UPDATE', [appointments, draftId]);
            const { rowCount } = await client.query(`INSERT INTO native_review_assignment (draft_id, track, submission_id, appointment_id, assigned_by)
                SELECT s.draft_id, s.track, s.id, p.id, $5 FROM unnest($1::uuid[], $2::uuid[]) pair(submission_id, appointment_id)
                JOIN native_submission s ON s.id = pair.submission_id AND s.draft_id = $3 AND s.track = $4 AND ${submitted}
                JOIN native_reviewer_appointment p ON p.id = pair.appointment_id AND (p.draft_id, p.track) = (s.draft_id, s.track) AND p.revoked_at IS NULL AND p.available
                WHERE NOT ${reviewerConflict}
                ON CONFLICT (submission_id, appointment_id) WHERE revoked_at IS NULL DO NOTHING`, [papers, appointments, draftId, track, req.user.sub]);
            const { rows: [over] } = await client.query(`SELECT 1 FROM native_reviewer_appointment p
                WHERE p.id = ANY($1::uuid[]) AND ${loadSql()} > LEAST($2, p.capacity) LIMIT 1`, [appointments, maxLoad]);
            if (rowCount !== pairs.length || over) throw new AppError('Something changed since the preview, so nothing was assigned. Preview the suggestions again.', 409);
            return { assigned: rowCount };
        }, { assigning: true }));
    }));
    return router;
}

module.exports = { createNativeSuggestionRouter };
