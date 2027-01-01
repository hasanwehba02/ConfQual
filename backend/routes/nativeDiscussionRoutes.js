const express = require('express');
const db = require('../config/database');
const { asyncHandler } = require('../middleware/errorHandler');
const { AppError, NotFoundError, ValidationError } = require('../utils/appError');
const { trackTemplates } = require('../services/trackPolicy');
const { uuid, conflictSql, withNativeChair, requireReviewerAssignment } = require('../services/nativeAccess');
const { text, readRequestId, readVersioned } = require('../services/requestFields');
const { openChairPaper, readReviews, authorReviews, stageWindow, refuseTrackConflict, reviewsOnTrack, appointChair } = require('../services/nativeDecisions');

const writing = 'Write between 1 and 10,000 characters.';

function readEntry(body) {
    return { ...readVersioned(body), body: text(body.body, 10000, writing, true) };
}

function readWindow(body) {
    const { track, stage, version, opensAt, closesAt } = body ?? {};
    const off = opensAt === null && closesAt === null;
    const [opens, closes] = [opensAt, closesAt].map(value => typeof value === 'string' && value.length <= 40 ? new Date(value) : new Date(NaN));
    if (!Object.hasOwn(trackTemplates, track ?? '') || !['rebuttal', 'meta_review', 'discussion'].includes(stage) ||
        !Number.isInteger(version) || version < 0 || version >= 2147483647 || (!off && !(closes > opens))) {
        throw new ValidationError('Choose a track, a stage, and a closing time after the opening time.');
    }
    return { track, stage, version, opens: off ? null : opens, closes: off ? null : closes };
}

function createNativeDiscussionRouter({ verifiedEmail, requireCreatorMfa }) {
    const router = express.Router();
    const verifiedRoute = (req, _res, next) => {
        req.verifiedEmail = verifiedEmail(req);
        if (!req.verifiedEmail) return next(new AppError('A verified email is required.', 403));
        next();
    };
    const protectedRoute = [requireCreatorMfa, verifiedRoute];
    const chairPaper = '/native-chair/:draftId/decisions/:submissionId';
    const reviewerDiscussion = '/native-reviewers/:draftId/assignments/:submissionId/discussion';
    const authorRebuttal = '/native-author/:draftId/tracks/:track/submissions/:submissionId/rebuttal';

    // Reviewers are numbered by when they were first assigned to the paper. Assignments are
    // revoked, never deleted, so a number never moves. $1 is the paper.
    const reviewerNumbers = `(SELECT p.reviewer_id, min(i.email) AS email,
            row_number() OVER (ORDER BY min(a.assigned_at), p.reviewer_id) AS number
        FROM native_review_assignment a JOIN native_reviewer_appointment p ON p.id = a.appointment_id
        JOIN native_reviewer_invitation i ON i.id = p.invitation_id
        WHERE a.submission_id = $1 GROUP BY p.reviewer_id)`;

    // Only chairs also get the email.
    async function readMessages(client, submissionId, viewer, asChair) {
        const { rows } = await client.query(`SELECT m.id, m.body, m.posted_at, m.author_id = $2 AND m.author_role = $3 AS mine,
                CASE WHEN m.author_role = 'chair' THEN 'Chair' ELSE 'Reviewer ' || n.number END AS author
                ${asChair ? `, CASE WHEN m.author_role = 'reviewer' THEN n.email END AS reviewer_email` : ''}
            FROM native_discussion_message m
            LEFT JOIN ${reviewerNumbers} n ON n.reviewer_id = m.author_id
            WHERE m.submission_id = $1 ORDER BY m.posted_at, m.id`, [submissionId, viewer, asChair ? 'chair' : 'reviewer']);
        return rows;
    }

    // The other reviewers' submitted reviews, numbered as in the messages: no names, and nothing
    // that was written to the chairs only. Reviews that no longer count are left out.
    async function readPeerReviews(client, submissionId, viewer) {
        const { rows: numbers } = await client.query(`SELECT v.review_id, n.number FROM native_submitted_review v
            JOIN native_review_assignment a ON a.id = v.assignment_id
            JOIN native_reviewer_appointment p ON p.id = a.appointment_id
            JOIN ${reviewerNumbers} n ON n.reviewer_id = p.reviewer_id
            WHERE v.submission_id = $1 AND p.reviewer_id <> $2 ORDER BY n.number`, [submissionId, viewer]);
        const counted = new Map((await readReviews(client, submissionId)).filter(review => review.counted)
            .map(review => [review.review_id, review]));
        return numbers.filter(row => counted.has(row.review_id)).map(row => {
            const { recommendation, confidence, comments_to_authors: comments } = counted.get(row.review_id);
            return { author: `Reviewer ${row.number}`, recommendation, confidence, comments_to_authors: comments };
        });
    }

    async function postMessage(client, submissionId, req, role) {
        const requestId = readRequestId(req.body);
        const body = text(req.body.body, 10000, writing, true);
        await client.query(`INSERT INTO native_discussion_message (submission_id, author_id, author_role, request_id, body)
            VALUES ($1, $2, $3, $4, $5) ON CONFLICT (submission_id, author_id, request_id) DO NOTHING`,
        [submissionId, req.user.sub, role, requestId, body]);
        const { rows: [saved] } = await client.query(`SELECT body = $4 AND author_role = $5 AS same FROM native_discussion_message
            WHERE submission_id = $1 AND author_id = $2 AND request_id = $3`, [submissionId, req.user.sub, requestId, body, role]);
        if (!saved.same) throw new AppError('This request ID was already used for a different message.', 409);
    }

    async function readEntries(client, submissionId, stage) {
        const { rows } = await client.query(`SELECT version, body, written_at FROM native_stage_entry
            WHERE submission_id = $1 AND stage = $2 ORDER BY version DESC`, [submissionId, stage]);
        return rows;
    }

    // The caller holds the submission lock.
    async function writeEntry(client, submissionId, stage, actor, entry) {
        const { rows: [existing] } = await client.query(`SELECT body = $4 AND written_by = $5 AND version = $6 AS same
            FROM native_stage_entry WHERE submission_id = $1 AND stage = $2 AND request_id = $3`,
        [submissionId, stage, entry.requestId, entry.body, actor, entry.version + 1]);
        if (existing?.same) return;
        if (existing) throw new AppError('This request ID was already used for different text.', 409);
        const [latest] = await readEntries(client, submissionId, stage);
        if ((latest?.version ?? 0) !== entry.version) throw new AppError('A newer version was saved. Reload it before saving yours.', 409);
        await client.query(`INSERT INTO native_stage_entry (submission_id, stage, version, request_id, body, written_by)
            VALUES ($1, $2, $3, $4, $5, $6)`, [submissionId, stage, entry.version + 1, entry.requestId, entry.body, actor]);
    }

    async function chairDiscussion(client, req, paper) {
        return {
            messages: await readMessages(client, paper.id, req.user.sub, true),
            rebuttals: await readEntries(client, paper.id, 'rebuttal'),
            meta_reviews: await readEntries(client, paper.id, 'meta_review'),
            meta_review_open: (await stageWindow(client, paper.draft_id, paper.track, 'meta_review')).open
        };
    }

    router.route(`${chairPaper}/discussion`)
        .get(...protectedRoute, asyncHandler(async (req, res) => {
            res.json(await withNativeChair(req, async client => chairDiscussion(client, req, await openChairPaper(client, req))));
        }))
        .post(...protectedRoute, asyncHandler(async (req, res) => {
            res.json(await withNativeChair(req, async client => {
                const paper = await openChairPaper(client, req);
                await postMessage(client, paper.id, req, 'chair');
                return chairDiscussion(client, req, paper);
            }));
        }));

    router.post(`${chairPaper}/meta-review`, ...protectedRoute, asyncHandler(async (req, res) => {
        const entry = readEntry(req.body);
        res.json(await withNativeChair(req, async client => {
            const paper = await openChairPaper(client, req);
            if (!(await stageWindow(client, paper.draft_id, paper.track, 'meta_review')).open) {
                throw new AppError('The meta-review stage is not open for this track.', 409);
            }
            await writeEntry(client, paper.id, 'meta_review', req.user.sub, entry);
            return chairDiscussion(client, req, paper);
        }));
    }));

    const submittedOwnReview = 'EXISTS (SELECT 1 FROM native_submitted_review v WHERE v.assignment_id = a.id)';

    router.get('/native-reviewers/discussions', ...protectedRoute, asyncHandler(async (req, res) => {
        const { rows } = await db.query(`SELECT s.draft_id, s.id AS submission_id, r.title, cp.name, cp.year
            FROM native_review_assignment a JOIN native_reviewer_appointment p ON p.id = a.appointment_id
            JOIN native_submission s ON s.id = a.submission_id
            JOIN conference_publication cp ON cp.draft_id = a.draft_id
            JOIN conference_draft d ON d.id = cp.draft_id
            JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
            JOIN LATERAL (SELECT title, status FROM native_submission_revision
                WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true
            WHERE p.reviewer_id = $1 AND a.revoked_at IS NULL AND p.revoked_at IS NULL AND r.status = 'submitted'
                AND ${submittedOwnReview} AND (SELECT w.opens_at FROM native_stage_window w WHERE (w.draft_id, w.track, w.stage) = (s.draft_id, s.track, 'discussion')
                    ORDER BY w.version DESC LIMIT 1) <= clock_timestamp() AND NOT ${conflictSql('s', '$1', '$2')}
            ORDER BY cp.name, cp.year, r.title, s.id`, [req.user.sub, req.verifiedEmail]);
        res.json(rows);
    }));

    // Reviewers can read a discussion once it has opened, and write while it is open.
    async function withDiscussant(req, callback) {
        return db.withTransaction(async client => {
            const assignment = await requireReviewerAssignment(client, req);
            const { rowCount } = await client.query(`SELECT 1 FROM native_review_assignment a
                WHERE a.id = $1 AND ${submittedOwnReview}`, [assignment.id]);
            if (!rowCount) throw new NotFoundError('Submit your own review to join the discussion.');
            const { started, open } = await stageWindow(client, assignment.draft_id, assignment.track, 'discussion');
            if (!started) throw new AppError('The chairs have not opened the discussion of this track yet.', 409);
            if (callback && !open) throw new AppError('The discussion of this track is closed. You can still read it.', 409);
            await callback?.(client, assignment.submission_id);
            return {
                open,
                reviews: await readPeerReviews(client, assignment.submission_id, req.user.sub),
                messages: await readMessages(client, assignment.submission_id, req.user.sub, false),
                rebuttals: await readEntries(client, assignment.submission_id, 'rebuttal')
            };
        });
    }

    router.route(reviewerDiscussion)
        .get(...protectedRoute, asyncHandler(async (req, res) => { res.json(await withDiscussant(req)); }))
        .post(...protectedRoute, asyncHandler(async (req, res) => {
            res.json(await withDiscussant(req, (client, submissionId) => postMessage(client, submissionId, req, 'reviewer')));
        }));

    async function readStages(client, draftId) {
        const { rows } = await client.query(`SELECT track, stage, version, opens_at, closes_at, set_at,
                version = max(version) OVER (PARTITION BY track, stage) AS current,
                version = max(version) OVER (PARTITION BY track, stage) AND
                    COALESCE(clock_timestamp() >= opens_at AND clock_timestamp() < closes_at, false) AS open
            FROM native_stage_window WHERE draft_id = $1 ORDER BY track, stage, version DESC`, [draftId]);
        return rows;
    }

    router.route('/native-chair/:draftId/stages')
        .get(...protectedRoute, asyncHandler(async (req, res) => { res.json(await withNativeChair(req, readStages)); }))
        .post(...protectedRoute, asyncHandler(async (req, res) => {
            const { track, stage, version, opens, closes } = readWindow(req.body);
            res.json(await withNativeChair(req, async (client, draftId) => {
                // Opening a rebuttal shows authors their reviews, so a chair with an interest in the
                // track may not do it.
                await refuseTrackConflict(client, req, draftId, track, 'change its stages');
                // An open discussion lets reviewers change their review. A chair who reviews on the track
                // may have read the other reviews, so another chair has to give that chance.
                if (stage === 'discussion' && opens && await reviewsOnTrack(client, draftId, track, req.user.sub)) {
                    throw new AppError(`You review a paper on this track. Ask another chair to open its discussion. ${appointChair}`, 403);
                }
                // Waits for a deadline extension in progress, so the deadline read next is the final one.
                await client.query('SELECT 1 FROM conference_publication WHERE draft_id = $1 FOR SHARE', [draftId]);
                const { rows: [policy] } = await client.query(
                    'SELECT deadline FROM native_published_track WHERE draft_id = $1 AND track = $2', [draftId, track]);
                if (opens && opens < policy.deadline) throw new ValidationError('A stage can open only after the track’s submission deadline.');
                const changed = new AppError('The stage was changed by someone else. Reload it first.', 409);
                if ((await stageWindow(client, draftId, track, stage)).version !== version) throw changed;
                try {
                    await client.query(`INSERT INTO native_stage_window (draft_id, track, stage, version, opens_at, closes_at, set_by)
                        VALUES ($1, $2, $3, $4, $5, $6, $7)`, [draftId, track, stage, version + 1, opens, closes, req.user.sub]);
                } catch (error) {
                    throw error.code === '23505' ? changed : error;
                }
                return readStages(client, draftId);
            }));
        }));

    // Locks the paper for one of its authors.
    async function withAuthorPaper(req, callback) {
        const { draftId, track, submissionId } = req.params;
        if (!uuid.test(draftId) || !Object.hasOwn(trackTemplates, track) || !uuid.test(submissionId)) throw new NotFoundError('Submission not found');
        return db.withTransaction(async client => {
            const { rows: [paper] } = await client.query(`SELECT s.id, s.author_id = $4 AS owner FROM native_submission s
                WHERE s.id = $1 AND s.draft_id = $2 AND s.track = $3 AND (s.author_id = $4 OR EXISTS (
                    SELECT 1 FROM native_submission_coauthor c WHERE c.submission_id = s.id AND c.account_id = $4)) FOR UPDATE OF s`,
            [submissionId, draftId, track, req.user.sub]);
            if (!paper) throw new NotFoundError('Submission not found');
            const { rows: [{ status }] } = await client.query(`SELECT status FROM native_submission_revision
                WHERE submission_id = $1 ORDER BY version DESC LIMIT 1`, [paper.id]);
            const stage = await stageWindow(client, draftId, track, 'rebuttal');
            const reviews = stage.open && status === 'submitted' ? authorReviews(await readReviews(client, paper.id)) : [];
            // Without a review there is nothing to answer.
            const open = reviews.length > 0;
            await callback?.(client, { ...paper, open });
            return { open, closes_at: open ? stage.closes_at : null, can_write: open && paper.owner, reviews,
                rebuttals: await readEntries(client, paper.id, 'rebuttal') };
        });
    }

    router.route(authorRebuttal)
        .get(verifiedRoute, asyncHandler(async (req, res) => { res.json(await withAuthorPaper(req)); }))
        .post(verifiedRoute, asyncHandler(async (req, res) => {
            const entry = readEntry(req.body);
            res.json(await withAuthorPaper(req, async (client, paper) => {
                if (!paper.owner) throw new AppError('Only the submitting author can send the response.', 403);
                if (!paper.open) throw new AppError('Author responses are not open for this paper.', 409);
                await writeEntry(client, paper.id, 'rebuttal', req.user.sub, entry);
            }));
        }));

    return router;
}

module.exports = { createNativeDiscussionRouter };
