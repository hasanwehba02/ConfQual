const { isDeepStrictEqual } = require('node:util');
const express = require('express');
const db = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');
const { trackTemplates } = require('../services/trackPolicy');
const { reviewForm, readAnswers, readHintRules, reviewProgressJoin } = require('../services/nativeReview');
const { conflictSql, withNativeChair, requireReviewerAssignment } = require('../services/nativeAccess');
const { queueReminders, readReminders } = require('../services/reviewReminderEmails');
const { emailSettings } = require('../utils/emailSender');
const { refuseTrackConflict, stageWindow } = require('../services/nativeDecisions');
const { requireVerifiedEmail } = require('../middleware/verifiedEmail');
const { uuid } = require('../utils/patterns');

const unavailable = 'Review assignment unavailable.';
const answerNames = reviewForm.fields.map(field => field.name);
const isCount = value => Number.isSafeInteger(value) && value >= 0;

function readInstant(value) {
    const instant = typeof value === 'string' ? new Date(value) : new Date(NaN);
    if (!Number.isFinite(instant.getTime()) || instant.toISOString() !== value || !/^[1-9]\d{3}-/.test(value)) {
        throw new ValidationError('Enter a valid UTC deadline.');
    }
    return value;
}

async function readDeadline(client, assignmentId) {
    const { rows: [row] } = await client.query(`SELECT due.deadline, COALESCE(clock_timestamp() < due.deadline, true) AS open
        FROM native_review_assignment a ${reviewProgressJoin} WHERE a.id = $1`, [assignmentId]);
    return row;
}

// A submitted review can change only while the discussion of its track is open. This is the same for
// everyone, so a chair who reviews gains nothing from having read the other reviews.
async function awaitingDiscussion(client, assignment) {
    const { rowCount: submitted } = await client.query('SELECT 1 FROM native_submitted_review WHERE assignment_id = $1', [assignment.id]);
    return submitted > 0 && !(await stageWindow(client, assignment.draft_id, assignment.track, 'discussion')).open;
}

// Runs a write with the paper, assignment, and review locked, in that order. Locking the
// paper first means a withdrawal or a new conflict lands wholly before or after the write.
async function writeReview(req, callback) {
    const { draftId, submissionId } = req.params;
    if (!uuid.test(draftId) || !uuid.test(submissionId)) throw new NotFoundError(unavailable);
    return db.withTransaction(async client => {
        await client.query('SELECT 1 FROM native_submission WHERE id = $1 AND draft_id = $2 FOR SHARE', [submissionId, draftId]);
        const assignment = await requireReviewerAssignment(client, req);
        await client.query('INSERT INTO native_review (assignment_id) VALUES ($1) ON CONFLICT DO NOTHING', [assignment.id]);
        const { rows: [review] } = await client.query('SELECT * FROM native_review WHERE assignment_id = $1 FOR UPDATE', [assignment.id]);
        return callback(client, assignment, review);
    });
}

function createNativeReviewRouter({ requireCreatorMfa }) {
    const router = express.Router();
    const protectedRoute = [requireCreatorMfa, requireVerifiedEmail];

    router.route('/native-reviewers/:draftId/assignments/:submissionId/review')
        .get(...protectedRoute, asyncHandler(async (req, res) => {
            res.json(await db.withTransaction(async client => {
                const assignment = await requireReviewerAssignment(client, req);
                // A reviewer who is assigned the paper again gets their earlier draft and history back.
                const own = `FROM native_review v JOIN native_review_assignment a ON a.id = v.assignment_id
                    JOIN native_reviewer_appointment p ON p.id = a.appointment_id`;
                const scope = [assignment.submission_id, req.user.sub, assignment.id];
                const { rows: [saved] } = await client.query(`SELECT v.draft, v.draft_saved_at,
                        CASE WHEN a.id = $3 THEN v.draft_version ELSE 0 END AS draft_version
                    ${own} WHERE a.submission_id = $1 AND p.reviewer_id = $2 AND (a.id = $3 OR v.draft IS NOT NULL)
                    ORDER BY a.id = $3 DESC, v.draft_saved_at DESC LIMIT 1`, scope);
                const { rows: history } = await client.query(`SELECT r.version, r.form_version, r.submission_version,
                        ${answerNames.map(name => `r.${name}`).join(', ')}, r.submitted_at, a.id = $3 AS current_assignment
                    ${own} JOIN native_review_revision r ON r.review_id = v.id
                    WHERE a.submission_id = $1 AND p.reviewer_id = $2 ORDER BY r.submitted_at DESC`, scope);
                return { form: reviewForm, hint_rules: (await readHintRules(client, assignment.draft_id))[assignment.track], submission_version: assignment.submission_version,
                    ...await readDeadline(client, assignment.id), awaiting_discussion: await awaitingDiscussion(client, assignment),
                    draft: saved?.draft ?? null, draft_version: saved?.draft_version ?? 0,
                    draft_saved_at: saved?.draft_saved_at ?? null, history };
            }));
        }))
        // Drafts stay writable after the deadline, so late text is kept in case the chair extends it.
        .put(...protectedRoute, asyncHandler(async (req, res) => {
            const { draftVersion, answers } = req.body ?? {};
            if (!isCount(draftVersion)) throw new ValidationError('Invalid draft version.');
            const draft = readAnswers(answers, { complete: false });
            res.json(await writeReview(req, async (client, _assignment, review) => {
                if (review.draft_version !== draftVersion) {
                    // A repeat of a save whose response was lost.
                    if (isDeepStrictEqual(review.draft, draft)) {
                        return { draft_version: review.draft_version, draft_saved_at: review.draft_saved_at };
                    }
                    throw new AppError('This draft was changed in another window. Nothing was overwritten.', 409);
                }
                const { rows: [saved] } = await client.query(`UPDATE native_review
                    SET draft = $2, draft_version = draft_version + 1, draft_saved_at = clock_timestamp()
                    WHERE id = $1 RETURNING draft_version, draft_saved_at`, [review.id, draft]);
                return saved;
            }));
        }))
        .post(...protectedRoute, asyncHandler(async (req, res) => {
            const { requestId, draftVersion, submissionVersion, answers: body } = req.body ?? {};
            if (typeof requestId !== 'string' || !uuid.test(requestId) || !isCount(draftVersion) || !isCount(submissionVersion)) {
                throw new ValidationError('Invalid review submission.');
            }
            const answers = readAnswers(body, { complete: true });
            const { created, receipt } = await writeReview(req, async (client, assignment, review) => {
                const { rows: [earlier] } = await client.query(`SELECT version, submission_version, submitted_at, ${answerNames.join(', ')}
                    FROM native_review_revision WHERE review_id = $1 AND request_id = $2`, [review.id, requestId]);
                if (earlier) {
                    if (earlier.submission_version !== submissionVersion || answerNames.some(name => earlier[name] !== answers[name])) {
                        throw new AppError('This request ID was already used for a different review.', 409);
                    }
                    return { created: false, receipt: { version: earlier.version, submitted_at: earlier.submitted_at } };
                }
                if (review.draft_version !== draftVersion) {
                    throw new AppError('This draft was changed in another window. Nothing was submitted.', 409);
                }
                if (assignment.submission_version !== submissionVersion) {
                    throw new AppError('The author has revised this paper. Open the new version before you submit.', 409);
                }
                if (!(await readDeadline(client, assignment.id)).open) {
                    throw new AppError('The review deadline has passed. Your draft is kept. Ask a chair for more time.', 403);
                }
                if (await awaitingDiscussion(client, assignment)) {
                    throw new AppError('You already submitted this review. You can change it only while the discussion of this track is open. Your draft is kept.', 409);
                }
                const { rows: [submitted] } = await client.query(`INSERT INTO native_review_revision
                    (review_id, version, request_id, form_version, submission_version, ${answerNames.join(', ')})
                    SELECT $1, COALESCE(max(version), 0) + 1, $2, $3, $4, ${answerNames.map((_, index) => `$${index + 5}`).join(', ')}
                    FROM native_review_revision WHERE review_id = $1
                    RETURNING version, submitted_at`,
                [review.id, requestId, reviewForm.version, submissionVersion, ...answerNames.map(name => answers[name])]);
                await client.query(`UPDATE native_review SET draft = NULL, draft_saved_at = NULL, draft_version = draft_version + 1
                    WHERE id = $1`, [review.id]);
                return { created: true, receipt: submitted };
            });
            res.status(created ? 201 : 200).json(receipt);
        }));

    // A certain conflict ends the reviewer's own access at once. An uncertain one is for a chair to decide.
    router.post('/native-reviewers/:draftId/assignments/:submissionId/conflict', ...protectedRoute, asyncHandler(async (req, res) => {
        const { draftId, submissionId } = req.params;
        const { certain } = req.body ?? {};
        const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
        if (!uuid.test(draftId) || !uuid.test(submissionId)) throw new NotFoundError(unavailable);
        if (typeof certain !== 'boolean' || (!certain && (!reason || reason.length > 1000 || reason.includes('\0') || !reason.isWellFormed()))) {
            throw new ValidationError('Describe the possible conflict in at most 1000 characters.');
        }
        await db.withTransaction(async client => {
            await client.query('SELECT 1 FROM native_submission WHERE id = $1 AND draft_id = $2 FOR UPDATE', [submissionId, draftId]);
            await requireReviewerAssignment(client, req);
            if (certain) {
                await client.query('INSERT INTO native_submission_conflict (submission_id, account_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
                    [submissionId, req.user.sub]);
                return;
            }
            const { rowCount } = await client.query(`INSERT INTO native_possible_conflict (submission_id, reviewer_id, reason)
                VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [submissionId, req.user.sub, reason]);
            if (!rowCount) throw new AppError('You already reported a possible conflict. A chair has not decided yet.', 409);
        });
        res.status(204).end();
    }));

    // Drafts are never selected here: a chair sees only that a review is still awaited.
    router.get('/native-chair/:draftId/submissions/:submissionId/reviews', ...protectedRoute, asyncHandler(async (req, res) => {
        const { submissionId } = req.params;
        if (!uuid.test(submissionId)) throw new NotFoundError(unavailable);
        res.json(await withNativeChair(req, async (client, draftId) => {
            const { rows: [paper] } = await client.query(`SELECT EXISTS (SELECT 1 FROM native_review_assignment a
                    JOIN native_reviewer_appointment p ON p.id = a.appointment_id
                    WHERE a.submission_id = s.id AND p.reviewer_id = $2 AND a.revoked_at IS NULL AND p.revoked_at IS NULL
                        AND NOT EXISTS (SELECT 1 FROM native_submitted_review v WHERE v.assignment_id = a.id)) AS own_review_due
                FROM native_submission s
                JOIN LATERAL (SELECT status FROM native_submission_revision WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true
                WHERE s.id = $4 AND s.draft_id = $1 AND r.status = 'submitted' AND NOT ${conflictSql('s')}`,
            [draftId, req.user.sub, req.verifiedEmail, submissionId]);
            if (!paper) throw new NotFoundError('Submission unavailable.');
            // A chair who is also reviewing this paper submits their own review before reading others.
            if (paper.own_review_due) throw new AppError('Submit your own review of this paper before you read the others.', 403);
            const { rows } = await client.query(`SELECT v.review_id, i.email, v.version, v.form_version, v.submission_version,
                    ${answerNames.map(name => `v.${name}`).join(', ')}, v.submitted_at,
                    (a.revoked_at IS NOT NULL OR p.revoked_at IS NOT NULL) AS assignment_ended
                FROM native_submitted_review v JOIN native_review_assignment a ON a.id = v.assignment_id
                JOIN native_reviewer_appointment p ON p.id = a.appointment_id
                JOIN native_reviewer_invitation i ON i.id = p.invitation_id
                WHERE v.submission_id = $1 ORDER BY v.submitted_at, v.review_id`, [submissionId]);
            return rows;
        }));
    }));

    router.get('/native-chair/:draftId/review-deadlines', ...protectedRoute, asyncHandler(async (req, res) => {
        res.json(await withNativeChair(req, async (client, draftId) => (await client.query(
            'SELECT track, deadline FROM native_review_deadline WHERE draft_id = $1 ORDER BY track DESC', [draftId])).rows));
    }));

    router.put('/native-chair/:draftId/review-deadlines/:track', ...protectedRoute, asyncHandler(async (req, res) => {
        const { track } = req.params;
        if (!Object.hasOwn(trackTemplates, track)) throw new NotFoundError('Track not found');
        const deadline = readInstant(req.body?.deadline);
        res.json(await withNativeChair(req, async (client, draftId) => {
            await refuseTrackConflict(client, req, draftId, track, 'set its review deadline');
            const { rows: [saved] } = await client.query(`INSERT INTO native_review_deadline (draft_id, track, deadline, set_by)
                SELECT $1, $2, $3::timestamptz, $4 WHERE $3::timestamptz > clock_timestamp()
                ON CONFLICT (draft_id, track) DO UPDATE SET deadline = EXCLUDED.deadline, set_by = EXCLUDED.set_by, set_at = clock_timestamp()
                RETURNING track, deadline`, [draftId, track, deadline, req.user.sub]);
            if (!saved) throw new ValidationError('The review deadline must be in the future.');
            return saved;
        }));
    }));

    router.get('/native-chair/:draftId/review-hints', ...protectedRoute, asyncHandler(async (req, res) => {
        res.json(await withNativeChair(req, readHintRules));
    }));

    router.put('/native-chair/:draftId/review-hints/:track', ...protectedRoute, asyncHandler(async (req, res) => {
        const { track } = req.params;
        if (!Object.hasOwn(trackTemplates, track)) throw new NotFoundError('Track not found');
        const { min_words: least, strong_score_words: strong } = req.body ?? {};
        if (![least, strong].every(value => isCount(value) && value <= 2000)) throw new ValidationError('Enter whole numbers of words from 0 to 2000.');
        res.json(await withNativeChair(req, async (client, draftId) => {
            await client.query(`INSERT INTO native_review_hint_rule (draft_id, track, min_words, strong_score_words, set_by) VALUES ($1, $2, $3, $4, $5)
                ON CONFLICT (draft_id, track) DO UPDATE SET min_words = EXCLUDED.min_words, strong_score_words = EXCLUDED.strong_score_words,
                    set_by = EXCLUDED.set_by, set_at = clock_timestamp()`, [draftId, track, least, strong, req.user.sub]);
            return readHintRules(client, draftId);
        }));
    }));

    router.put('/native-chair/:draftId/review-assignments/:assignmentId/extension', ...protectedRoute, asyncHandler(async (req, res) => {
        const { assignmentId } = req.params;
        if (!uuid.test(assignmentId)) throw new NotFoundError(unavailable);
        const until = readInstant(req.body?.until);
        res.json(await withNativeChair(req, async (client, draftId) => {
            const { rows: [assignment] } = await client.query(`SELECT track_deadline.deadline,
                    $5::timestamptz > GREATEST(track_deadline.deadline, clock_timestamp()) AS later,
                    p.reviewer_id = $2 AND submitted.version IS NOT NULL AS own_submitted
                FROM native_review_assignment a JOIN native_reviewer_appointment p ON p.id = a.appointment_id
                JOIN native_submission s ON s.id = a.submission_id ${reviewProgressJoin}
                WHERE a.draft_id = $1 AND a.id = $4 AND a.revoked_at IS NULL AND p.revoked_at IS NULL AND NOT ${conflictSql('s')}
                FOR UPDATE OF a`, [draftId, req.user.sub, req.verifiedEmail, assignmentId, until]);
            if (!assignment) throw new NotFoundError(unavailable);
            if (assignment.own_submitted) {
                throw new AppError('You cannot give yourself more time to change your own review. Ask another chair, or move the deadline of the whole track.', 403);
            }
            if (!assignment.deadline) throw new AppError('Set a review deadline for this track first.', 409);
            if (!assignment.later) throw new ValidationError('The extension must be later than now and the track deadline.');
            await client.query('UPDATE native_review_assignment SET extended_until = $2 WHERE id = $1', [assignmentId, until]);
            return readDeadline(client, assignmentId);
        }));
    }));

    const emailPath = '/native-chair/:draftId/review-reminder-emails/:track';
    const withTrack = (req, callback) => {
        if (!Object.hasOwn(trackTemplates, req.params.track)) throw new NotFoundError('Track not found');
        return withNativeChair(req, callback);
    };
    const requireEmail = () => {
        if (!emailSettings()) throw new AppError('Email is not set up on this server.', 409);
    };
    const chair = req => [req.params.track, req.user.sub, req.verifiedEmail];

    router.get(emailPath, ...protectedRoute, asyncHandler(async (req, res) => {
        res.json(await withTrack(req, (client, draftId) => readReminders(client, draftId, ...chair(req))));
    }));

    router.post(emailPath, ...protectedRoute, asyncHandler(async (req, res) => {
        const appointments = req.body?.appointments;
        if (!Array.isArray(appointments) || !appointments.length || appointments.length > 1000 || !appointments.every(id => typeof id === 'string' && uuid.test(id))) {
            throw new ValidationError('Choose the reviewers to email.');
        }
        res.status(202).json(await withTrack(req, async (client, draftId) => {
            requireEmail();
            return { queued: await queueReminders(client, draftId, ...chair(req), appointments) };
        }));
    }));

    // The days before the deadline, or null for no automatic email.
    router.put(emailPath, ...protectedRoute, asyncHandler(async (req, res) => {
        const days = req.body?.daysBefore;
        if (days !== null && !(Number.isInteger(days) && days >= 1 && days <= 14)) throw new ValidationError('Choose 1 to 14 days, or no automatic email.');
        await withTrack(req, async (client, draftId) => {
            if (days !== null) requireEmail();
            const { rowCount } = await client.query('UPDATE native_review_deadline SET email_days_before = $3 WHERE draft_id = $1 AND track = $2',
                [draftId, req.params.track, days]);
            if (!rowCount && days !== null) throw new AppError('Set a review deadline for this track first.', 409);
        });
        res.status(204).end();
    }));

    // At most one reminder for each deadline. It shows in the reviewer's own list; nothing is emailed.
    router.post('/native-chair/:draftId/review-assignments/:assignmentId/reminder', ...protectedRoute, asyncHandler(async (req, res) => {
        const { assignmentId } = req.params;
        if (!uuid.test(assignmentId)) throw new NotFoundError(unavailable);
        await withNativeChair(req, async (client, draftId) => {
            const { rows: [assignment] } = await client.query(`SELECT submitted.version,
                    a.reminded_at IS NOT NULL AND a.reminded_deadline IS NOT DISTINCT FROM due.deadline AS reminded
                FROM native_review_assignment a JOIN native_reviewer_appointment p ON p.id = a.appointment_id
                JOIN native_submission s ON s.id = a.submission_id ${reviewProgressJoin}
                WHERE a.draft_id = $1 AND a.id = $4 AND a.revoked_at IS NULL AND p.revoked_at IS NULL AND NOT ${conflictSql('s')}
                FOR UPDATE OF a`, [draftId, req.user.sub, req.verifiedEmail, assignmentId]);
            if (!assignment) throw new NotFoundError(unavailable);
            if (assignment.version) throw new AppError('This review is already submitted.', 409);
            if (assignment.reminded) throw new AppError('This reviewer was already reminded about the current deadline.', 409);
            await client.query(`UPDATE native_review_assignment SET reminded_at = clock_timestamp(), reminded_deadline = (
                    SELECT due.deadline FROM native_review_assignment a ${reviewProgressJoin} WHERE a.id = $1)
                WHERE id = $1`, [assignmentId]);
        });
        res.status(204).end();
    }));

    return router;
}

module.exports = { createNativeReviewRouter };
