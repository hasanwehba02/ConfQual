const { createHash } = require('node:crypto');
const { AppError, NotFoundError } = require('../utils/appError');
const { conflictSql, personalConflictSql, confirmedConflictSql } = require('./nativeAccess');
const { renderNotification } = require('./notificationTemplates');
const { uuid } = require('../utils/patterns');

const appointChair = 'If there is no other eligible chair, the lead chair can invite an assisting chair in Conference setup.';
const unavailable = `Paper unavailable. If you have a conflict, leave the decision to another eligible chair. ${appointChair}`;

// A chair who also reviews the paper must not read the other reviews before submitting their own.
const ownReviewPending = account => `EXISTS (SELECT 1 FROM native_review_assignment oa
    JOIN native_reviewer_appointment op ON op.id = oa.appointment_id
    WHERE oa.submission_id = s.id AND op.reviewer_id = ${account} AND oa.revoked_at IS NULL AND op.revoked_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM native_submitted_review v WHERE v.assignment_id = oa.id))`;
const ownReviewPendingSql = ownReviewPending('$2');

// True when the reviewer could read someone else's submitted review of the paper as a chair. Reads
// are not recorded, so having had access counts. A removed chair counts if the review came first.
const couldReadReviewsSql = (submission, reviewer) => `EXISTS (SELECT 1 FROM native_review_assignment seen
    JOIN native_reviewer_appointment writer ON writer.id = seen.appointment_id AND writer.reviewer_id <> ${reviewer}
    JOIN native_review written ON written.assignment_id = seen.id
    JOIN native_review_revision arrived ON arrived.review_id = written.id AND arrived.version = 1
    JOIN conference_draft held ON held.id = seen.draft_id
    WHERE seen.submission_id = ${submission} AND (held.lead_user_id = ${reviewer} OR EXISTS (
        SELECT 1 FROM native_chair_invitation role WHERE role.draft_id = held.id AND role.accepted_by = ${reviewer}
            AND (role.status = 'accepted' OR role.resolved_at > arrived.submitted_at))))`;

async function hasTrackConflict(client, draftId, track, account, email) {
    const { rowCount } = await client.query(`SELECT 1 FROM native_submission s
        JOIN LATERAL (SELECT status FROM native_submission_revision
            WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true
        WHERE s.draft_id = $1 AND s.track = $4 AND r.status = 'submitted' AND ${confirmedConflictSql('s')}
        LIMIT 1`, [draftId, account, email, track]);
    return rowCount > 0;
}

async function reviewsOnTrack(client, draftId, track, account) {
    const { rowCount } = await client.query(`SELECT 1 FROM native_review_assignment a
        JOIN native_reviewer_appointment p ON p.id = a.appointment_id
        WHERE p.draft_id = $1 AND p.track = $2 AND p.reviewer_id = $3 AND a.revoked_at IS NULL AND p.revoked_at IS NULL
        LIMIT 1`, [draftId, track, account]);
    return rowCount > 0;
}

// Settings of a whole track also affect the paper a chair has a conflict with. With
// `leadIfAlone`, returns true instead when the caller is the lead chair and every other chair has
// a conflict on the track as well.
async function refuseTrackConflict(client, req, draftId, track, change, { leadIfAlone = false } = {}) {
    if (!await hasTrackConflict(client, draftId, track, req.user.sub, req.verifiedEmail)) return false;
    if (leadIfAlone) {
        const { rows: chairs } = await client.query(`SELECT d.lead_user_id AS lead, i.accepted_by AS other FROM conference_draft d
            LEFT JOIN native_chair_invitation i ON i.draft_id = d.id AND i.status = 'accepted' WHERE d.id = $1`, [draftId]);
        let alone = chairs[0].lead === req.user.sub;
        for (const { other } of chairs) alone &&= !other || await hasTrackConflict(client, draftId, track, other, null);
        if (alone) return true;
    }
    throw new AppError(`You have a conflict of interest on this track. Ask another chair to ${change}. ${appointChair}`, 403);
}

// Locks the paper and returns its state. Throws unless the calling chair may handle it.
async function lockChairPaper(client, req, submissionId = req.params.submissionId) {
    if (typeof submissionId !== 'string' || !uuid.test(submissionId)) throw new NotFoundError(unavailable);
    // Locked on its own first: the next statement then sees whatever a concurrent writer committed.
    await client.query('SELECT 1 FROM native_submission WHERE id = $1 AND draft_id = $2 FOR UPDATE',
        [submissionId, req.params.draftId]);
    const { rows: [paper] } = await client.query(`SELECT s.id, s.draft_id, s.track, r.version, r.status, r.title,
            ${ownReviewPendingSql} AS own_review_pending
        FROM native_submission s JOIN LATERAL (SELECT version, status, title FROM native_submission_revision
            WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true
        WHERE s.id = $1 AND s.draft_id = $4 AND NOT ${conflictSql('s')}`,
    [submissionId, req.user.sub, req.verifiedEmail, req.params.draftId]);
    if (!paper) throw new NotFoundError(unavailable);
    return paper;
}

// The paper with everything a deciding chair may read.
async function openChairPaper(client, req) {
    const paper = await lockChairPaper(client, req);
    if (paper.own_review_pending) throw new AppError('Submit your own review of this paper before reading the others.', 409);
    if (paper.status !== 'submitted') throw new AppError('This paper was withdrawn.', 409);
    return paper;
}

// `counted` is false once the reviewer lost access or gained a conflict. Chairs still see
// the review, marked; authors do not receive it.
async function readReviews(client, submissionId) {
    const { rows } = await client.query(`SELECT v.review_id, v.version, v.submission_version, v.recommendation,
            v.confidence, v.comments_to_authors, v.comments_to_chairs, v.ai_use, v.submitted_at, i.email AS reviewer_email,
            a.revoked_at IS NULL AND p.revoked_at IS NULL AND NOT ${personalConflictSql('s', 'p.reviewer_id', 'i.email')} AS counted
        FROM native_submitted_review v
        JOIN native_submission s ON s.id = v.submission_id
        JOIN native_review_assignment a ON a.id = v.assignment_id
        JOIN native_reviewer_appointment p ON p.id = a.appointment_id
        JOIN native_reviewer_invitation i ON i.id = p.invitation_id
        WHERE v.submission_id = $1 ORDER BY v.review_id`, [submissionId]);
    return rows;
}

// The part of each review an author may read: no identity, scores, or comments to chairs.
const authorReviews = reviews => reviews.filter(review => review.counted)
    .map((review, index) => ({ label: `Review ${index + 1}`, comments: review.comments_to_authors }));

// Everything an author receives. The preview shows this object and the release stores it.
function authorContent({ outcome, message_to_authors: message }, reviews, update) {
    return { outcome, message, update, reviews: authorReviews(reviews) };
}

// The stage's current window. `open` is false when it is off, scheduled, or over.
async function stageWindow(client, draftId, track, stage) {
    const { rows: [row] } = await client.query(`SELECT version, opens_at, closes_at, COALESCE(clock_timestamp() >= opens_at, false) AS started,
            COALESCE(clock_timestamp() >= opens_at AND clock_timestamp() < closes_at, false) AS open
        FROM native_stage_window WHERE draft_id = $1 AND track = $2 AND stage = $3
        ORDER BY version DESC LIMIT 1`, [draftId, track, stage]);
    return row ?? { version: 0, opens_at: null, closes_at: null, started: false, open: false };
}

// The latest decision on a paper as its author would receive it, or the reason it cannot be released.
async function prepareRelease(client, paper) {
    const base = { submissionId: paper.id, title: paper.title };
    if (paper.own_review_pending) return { ...base, status: 'own_review_pending' };
    if (paper.status !== 'submitted') return { ...base, status: 'withdrawn' };
    const { rows: [decision] } = await client.query(`SELECT d.version, d.outcome, d.message_to_authors, d.submission_version,
            EXISTS (SELECT 1 FROM native_decision_release x WHERE x.submission_id = d.submission_id
                AND x.decision_version = d.version) AS released,
            EXISTS (SELECT 1 FROM native_decision_release x WHERE x.submission_id = d.submission_id) AS update,
            ${conflictSql('s', 'd.decided_by', 'd.decided_email')} AS decider_conflicted
        FROM native_decision d JOIN native_submission s ON s.id = d.submission_id WHERE d.submission_id = $1 ORDER BY d.version DESC LIMIT 1`, [paper.id]);
    if (!decision) return { ...base, status: 'undecided' };
    if (decision.released) return { ...base, status: 'already_released', version: decision.version };
    if (decision.submission_version !== paper.version) return { ...base, status: 'paper_changed', version: decision.version };
    // The chair declared or gained the conflict after deciding, so another chair has to decide.
    if (decision.decider_conflicted) return { ...base, status: 'decider_conflicted', version: decision.version };
    for (const stage of ['rebuttal', 'meta_review']) {
        if ((await stageWindow(client, paper.draft_id, paper.track, stage)).open) {
            return { ...base, status: 'stage_open', version: decision.version };
        }
    }
    const content = authorContent(decision, await readReviews(client, paper.id), decision.update);
    const { rows: [conference] } = await client.query(
        'SELECT name, year FROM conference_publication WHERE draft_id = $1', [paper.draft_id]);
    const template = decision.update ? 'decision_updated' : 'decision_released';
    // Signing in is the only way to read the decision; the link itself grants nothing.
    const variables = { conference_name: conference.name, conference_year: conference.year, paper_title: paper.title, sign_in_link: '/' };
    return {
        ...base, status: 'ready', version: decision.version, content,
        notification: { template, variables, ...renderNotification(template, variables) },
        contentHash: createHash('sha256').update(JSON.stringify(content)).digest('hex')
    };
}

// Holds one notification per author account. Nothing delivers them yet.
async function queueNotifications(client, submissionId, version, { template, variables }) {
    await client.query(`INSERT INTO native_notification_outbox
            (submission_id, decision_version, recipient_id, email, template, variables)
        SELECT $1, $2, person.id, person.email, $3, $4 FROM (
            SELECT s.author_id AS id, (SELECT r.author_email FROM native_submission_revision r
                WHERE r.submission_id = s.id ORDER BY r.version DESC LIMIT 1) AS email
            FROM native_submission s WHERE s.id = $1
            UNION ALL SELECT c.account_id, c.email FROM native_submission_coauthor c WHERE c.submission_id = $1) person
        ON CONFLICT DO NOTHING`, [submissionId, version, template, variables]);
}

module.exports = {
    ownReviewPending, ownReviewPendingSql, couldReadReviewsSql, refuseTrackConflict, reviewsOnTrack, appointChair, lockChairPaper, openChairPaper, readReviews, authorReviews, stageWindow, prepareRelease, queueNotifications
};
