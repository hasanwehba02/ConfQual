const express = require('express');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');
const { trackTemplates } = require('../services/trackPolicy');
const { uuid, conflictSql, withNativeChair } = require('../services/nativeAccess');
const { couldReadReviewsSql } = require('../services/nativeDecisions');
const { suggestAssignments } = require('../services/reviewerSuggestions');

const submitted = `(SELECT h.status FROM native_submission_revision h WHERE h.submission_id = s.id ORDER BY h.version DESC LIMIT 1) = 'submitted'`;
// As in the manual assignment: every address the reviewer accepted an invitation with counts,
// and a possible conflict they reported blocks until a chair decides on it.
const reviewerConflict = `(${couldReadReviewsSql('s.id', 'p.reviewer_id')} OR EXISTS (SELECT 1 FROM native_possible_conflict q
    WHERE q.submission_id = s.id AND q.reviewer_id = p.reviewer_id AND q.resolution IS NULL) OR EXISTS (SELECT 1 FROM native_reviewer_invitation known WHERE known.draft_id = s.draft_id
    AND known.accepted_by = p.reviewer_id AND ${conflictSql('s', 'p.reviewer_id', 'known.email')}))`;
const loadSql = `(SELECT count(*)::int FROM native_review_assignment a JOIN native_submission s ON s.id = a.submission_id
    WHERE a.appointment_id = p.id AND a.revoked_at IS NULL AND ${submitted})`;

// Assignment assistance (P6-06). Nothing is assigned until a chair confirms a list.
function createNativeSuggestionRouter({ verifiedEmail, requireCreatorMfa }) {
    const router = express.Router();
    const chairRoute = [requireCreatorMfa, (req, _res, next) => {
        req.verifiedEmail = verifiedEmail(req);
        next(req.verifiedEmail ? undefined : new AppError('A verified email is required.', 403));
    }];
    const path = '/native-chair/:draftId/reviewers/:track/suggestions';

    // A reviewer's workload could show a chair who reviews a paper they have a conflict with.
    const withTrack = (req, callback) => withNativeChair(req, async (client, draftId) => {
        const { track } = req.params;
        if (!Object.hasOwn(trackTemplates, track)) throw new NotFoundError('Track not found');
        const { rowCount } = await client.query(`SELECT 1 FROM native_submission s WHERE s.draft_id = $1 AND s.track = $4 AND ${submitted}
            AND ${conflictSql('s')} LIMIT 1`, [draftId, req.user.sub, req.verifiedEmail, track]);
        if (rowCount) throw new AppError('You cannot use suggestions on this track because you have, or may have, a conflict of interest on it. Ask another chair, or assign reviewers one at a time.', 403);
        return callback(client, draftId, track);
    });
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
                    WHERE a.submission_id = s.id AND a.revoked_at IS NULL AND p.revoked_at IS NULL) AS assigned
                FROM native_submission s JOIN LATERAL (SELECT title FROM native_submission_revision WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true
                WHERE s.draft_id = $1 AND s.track = $2 AND ${submitted}
                    AND NOT EXISTS (SELECT 1 FROM native_released_decision x WHERE x.submission_id = s.id)`, [draftId, track]);
            const { rows: reviewers } = await client.query(`SELECT p.id, i.email, p.capacity, ${loadSql} AS load FROM native_reviewer_appointment p
                JOIN native_reviewer_invitation i ON i.id = p.invitation_id WHERE p.draft_id = $1 AND p.track = $2 AND p.revoked_at IS NULL AND p.available`, [draftId, track]);
            const { rows: conflicts } = await client.query(`SELECT s.id || ':' || p.id AS pair FROM native_submission s
                JOIN native_reviewer_appointment p ON (p.draft_id, p.track) = (s.draft_id, s.track) AND p.revoked_at IS NULL
                WHERE s.draft_id = $1 AND s.track = $2 AND ${reviewerConflict}`, [draftId, track]);
            return suggestAssignments({ papers, reviewers, conflicts: new Set(conflicts.map(row => row.pair)), perPaper, maxLoad });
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
            await client.query('SELECT 1 FROM native_submission WHERE id = ANY($1::uuid[]) AND draft_id = $2 ORDER BY id FOR UPDATE', [papers, draftId]);
            await client.query('SELECT 1 FROM native_reviewer_appointment WHERE id = ANY($1::uuid[]) AND draft_id = $2 ORDER BY id FOR UPDATE', [appointments, draftId]);
            const { rowCount } = await client.query(`INSERT INTO native_review_assignment (draft_id, track, submission_id, appointment_id, assigned_by)
                SELECT s.draft_id, s.track, s.id, p.id, $5 FROM unnest($1::uuid[], $2::uuid[]) pair(submission_id, appointment_id)
                JOIN native_submission s ON s.id = pair.submission_id AND s.draft_id = $3 AND s.track = $4 AND ${submitted}
                JOIN native_reviewer_appointment p ON p.id = pair.appointment_id AND (p.draft_id, p.track) = (s.draft_id, s.track) AND p.revoked_at IS NULL AND p.available
                WHERE NOT ${reviewerConflict}
                ON CONFLICT (submission_id, appointment_id) WHERE revoked_at IS NULL DO NOTHING`, [papers, appointments, draftId, track, req.user.sub]);
            const { rows: [over] } = await client.query(`SELECT 1 FROM native_reviewer_appointment p
                WHERE p.id = ANY($1::uuid[]) AND ${loadSql} > LEAST($2, p.capacity) LIMIT 1`, [appointments, maxLoad]);
            if (rowCount !== pairs.length || over) throw new AppError('Something changed since the preview, so nothing was assigned. Preview the suggestions again.', 409);
            return { assigned: rowCount };
        }));
    }));
    return router;
}

module.exports = { createNativeSuggestionRouter };
