const db = require('../config/database');
const { AppError, NotFoundError } = require('../utils/appError');
const { importedConflict, importedAccountConflict, importedSourceMissing } = require('./importedConflict');

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Every address the account proved it owns in the conference: the current one, and those it
// accepted an invitation, submitted a paper or joined one as coauthor with. Changing the
// account email therefore cannot hide a conflict. `email` may not use the aliases below.
const ownAddresses = (draft, actor, email) => `(SELECT ${email}::text AS address
    ${['reviewer', 'chair', 'author'].map(kind => `UNION SELECT invited.email FROM native_${kind}_invitation invited
        WHERE invited.draft_id = ${draft} AND invited.accepted_by = ${actor}`).join(' ')}
    UNION SELECT past.author_email FROM native_submission mine JOIN native_submission_revision past ON past.submission_id = mine.id
        WHERE mine.draft_id = ${draft} AND mine.author_id = ${actor}
    UNION SELECT joined.email FROM native_submission_coauthor joined JOIN native_submission mine ON mine.id = joined.submission_id
        WHERE mine.draft_id = ${draft} AND joined.account_id = ${actor})`;

const conflicts = (alias, actor, email, listed) => `${alias}.author_id = ${actor} OR EXISTS (
    SELECT 1 FROM native_submission_conflict x WHERE x.submission_id = ${alias}.id AND x.account_id = ${actor}) OR EXISTS (
    SELECT 1 FROM ${ownAddresses(`${alias}.draft_id`, actor, email)} own
    WHERE EXISTS (SELECT 1 FROM native_submission_revision h WHERE h.submission_id = ${alias}.id AND (h.author_email = own.address
        ${listed ? "OR h.coauthors @> jsonb_build_array(jsonb_build_object('email', own.address))" : ''})) OR EXISTS (
        SELECT 1 FROM native_import_continuation ic WHERE ic.submission_id = ${alias}.id AND ic.status IN ('claimed', 'linked') AND
            ${importedConflict('ic', 'own.address')})) OR EXISTS (
    SELECT 1 FROM native_import_continuation ic WHERE ic.submission_id = ${alias}.id AND ic.status IN ('claimed', 'linked') AND
        (${importedAccountConflict('ic', actor)} ${listed ? `OR ${importedSourceMissing('ic')}` : ''}))`;

// True when the account behind the actor/email parameters may not handle this submission.
const conflictSql = (alias, actor = '$2', email = '$3') => `(${conflicts(alias, actor, email, true)})`;

// The same without unconfirmed coauthor listings and deleted imports. Use it for actions on a
// whole track: otherwise any author could block every chair by naming them.
const confirmedConflictSql = (alias, actor = '$2', email = '$3') => `(${conflicts(alias, actor, email, false)})`;

// Without the address, every email comparison above is silently false.
function requireVerifiedEmail(req) {
    if (!req.verifiedEmail) throw new AppError('A verified email is required.', 403);
}

// Runs the callback in a transaction that holds the caller's lead or assisting chair grant.
async function withNativeChair(req, callback) {
    requireVerifiedEmail(req);
    const { draftId } = req.params;
    if (!uuid.test(draftId)) throw new NotFoundError('Conference not found');
    return db.withTransaction(async client => {
        const { rows: [draft] } = await client.query(`SELECT d.lead_user_id FROM conference_publication p
            JOIN conference_draft d ON d.id = p.draft_id
            JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
            WHERE p.draft_id = $1 FOR SHARE OF m`, [draftId]);
        if (!draft) throw new NotFoundError('Conference not found');
        if (draft.lead_user_id !== req.user.sub) {
            const { rowCount } = await client.query(`SELECT 1 FROM native_chair_invitation
                WHERE draft_id = $1 AND accepted_by = $2 AND status = 'accepted' FOR SHARE`, [draftId, req.user.sub]);
            if (!rowCount) throw new NotFoundError('Conference not found');
        }
        return callback(client, draftId);
    });
}

// The caller's active, unconflicted assignment on a submitted paper. Holds the assignment
// and appointment so a revocation cannot slip in before the surrounding write commits.
async function requireReviewerAssignment(client, req) {
    requireVerifiedEmail(req);
    const { draftId, submissionId } = req.params;
    if (!uuid.test(draftId) || !uuid.test(submissionId)) throw new NotFoundError('Review assignment unavailable.');
    const { rows: [row] } = await client.query(`SELECT a.id, a.submission_id, a.draft_id, a.track, a.assigned_at,
            r.version AS submission_version, t.template
        FROM native_review_assignment a
        JOIN native_reviewer_appointment p ON p.id = a.appointment_id
        JOIN native_submission s ON s.id = a.submission_id
        JOIN conference_draft d ON d.id = a.draft_id
        JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
        JOIN draft_track_policy t ON (t.draft_id, t.track, t.version) = (s.draft_id, s.track, s.policy_version)
        JOIN LATERAL (SELECT version, status FROM native_submission_revision
            WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true
        WHERE a.submission_id = $1 AND p.reviewer_id = $2 AND a.draft_id = $4 AND a.revoked_at IS NULL
            AND p.revoked_at IS NULL AND r.status = 'submitted' AND NOT ${conflictSql('s')}
        FOR SHARE OF a, p`, [submissionId, req.user.sub, req.verifiedEmail, draftId]);
    if (!row) throw new NotFoundError('Review assignment unavailable.');
    return row;
}

module.exports = { uuid, ownAddresses, conflictSql, confirmedConflictSql, withNativeChair, requireReviewerAssignment };
