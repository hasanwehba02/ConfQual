const db = require('../config/database');
const { AppError, NotFoundError } = require('../utils/appError');
const { importedConflict, importedSourceMissing } = require('./importedConflict');

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// True when the account behind the actor/email parameters may not handle this submission.
// The account keeps every address it accepted an invitation with in the conference, also
// after it changes its email. `email` may not use the aliases `own` or `invited`.
const conflictSql = (alias, actor = '$2', email = '$3') => `(${alias}.author_id = ${actor} OR EXISTS (
    SELECT 1 FROM native_submission_conflict x WHERE x.submission_id = ${alias}.id AND x.account_id = ${actor}) OR EXISTS (
    SELECT 1 FROM (SELECT ${email}::text AS address UNION
        SELECT invited.email FROM native_reviewer_invitation invited
            WHERE invited.draft_id = ${alias}.draft_id AND invited.accepted_by = ${actor} UNION
        SELECT invited.email FROM native_chair_invitation invited
            WHERE invited.draft_id = ${alias}.draft_id AND invited.accepted_by = ${actor}) own
    WHERE EXISTS (SELECT 1 FROM native_submission_revision h WHERE h.submission_id = ${alias}.id AND
        (h.author_email = own.address OR h.coauthors @> jsonb_build_array(jsonb_build_object('email', own.address)))) OR EXISTS (
        SELECT 1 FROM native_import_continuation ic WHERE ic.submission_id = ${alias}.id AND ic.status IN ('claimed', 'linked') AND
            ${importedConflict('ic', 'own.address')})) OR EXISTS (
    SELECT 1 FROM native_import_continuation ic WHERE ic.submission_id = ${alias}.id AND ic.status IN ('claimed', 'linked') AND
        ${importedSourceMissing('ic')}))`;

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

module.exports = { uuid, conflictSql, withNativeChair, requireReviewerAssignment };
