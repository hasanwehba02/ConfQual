const { conflictSql, requireAssignable } = require('./nativeAccess');
const { couldReadReviewsSql } = require('./nativeDecisions');

// "dg" is a delegation. The joins below reach its reviewer (p), paper (s) and lead chair (d).
const delegations = `native_review_delegation dg
    JOIN native_review_assignment a ON a.id = dg.assignment_id
    JOIN native_reviewer_appointment p ON p.id = a.appointment_id
    JOIN native_reviewer_invitation i ON i.id = p.invitation_id
    JOIN native_submission s ON s.id = a.submission_id
    JOIN conference_publication cp ON cp.draft_id = dg.draft_id
    JOIN conference_draft d ON d.id = cp.draft_id
    JOIN workspace_member m ON m.workspace_id = d.workspace_id AND m.user_id = d.lead_user_id AND m.role = 'admin'
    JOIN LATERAL (SELECT * FROM native_submission_revision WHERE submission_id = s.id ORDER BY version DESC LIMIT 1) r ON true`;

// The reviewer still has the paper and delegation is on. Nothing here depends on the subreviewer:
// the limits use it, so a difference would tell the reviewer who has a conflict with a blind paper.
const usable = `a.revoked_at IS NULL AND p.revoked_at IS NULL AND r.status = 'submitted'
    AND NOT ${conflictSql('s', 'p.reviewer_id', 'i.email')}
    AND EXISTS (SELECT 1 FROM native_delegation_policy o WHERE (o.draft_id, o.track) = (a.draft_id, a.track))
    AND NOT EXISTS (SELECT 1 FROM native_conference_archive z WHERE z.draft_id = dg.draft_id AND z.reopened_at IS NULL)`;

const otherRole = account => `(${account} = d.lead_user_id OR ${account} = p.reviewer_id
    OR EXISTS (SELECT 1 FROM native_chair_invitation cx WHERE cx.draft_id = dg.draft_id AND cx.accepted_by = ${account} AND cx.status = 'accepted')
    OR EXISTS (SELECT 1 FROM native_review_assignment ax JOIN native_reviewer_appointment px ON px.id = ax.appointment_id
        WHERE ax.submission_id = s.id AND px.reviewer_id = ${account} AND ax.revoked_at IS NULL AND px.revoked_at IS NULL)
    -- A reviewer the chairs removed does not keep a way back in.
    OR EXISTS (SELECT 1 FROM native_reviewer_appointment px WHERE px.draft_id = dg.draft_id AND px.reviewer_id = ${account}
        AND px.revoked_at >= dg.approved_at)
    -- The two rules of a manual assignment: helping must not be a way around them.
    OR ${couldReadReviewsSql('s.id', account)}
    OR EXISTS (SELECT 1 FROM native_possible_conflict q WHERE q.submission_id = s.id AND q.reviewer_id = ${account} AND q.resolution IS NULL))`;

// Another reviewer already has this person's help on the same paper.
const helpsAnother = account => `EXISTS (SELECT 1 FROM native_review_delegation dx JOIN native_review_assignment ax ON ax.id = dx.assignment_id
    JOIN native_reviewer_appointment px ON px.id = ax.appointment_id
    WHERE ax.submission_id = s.id AND dx.id <> dg.id AND (dx.accepted_by = ${account} OR dx.email = dg.email)
        AND dx.status IN ('pending', 'accepted') AND dx.expires_at > clock_timestamp() AND ax.revoked_at IS NULL AND px.revoked_at IS NULL)`;

// Before acceptance only the address is known, so check every account the conference knows it by.
const knownAccounts = `(SELECT dg.accepted_by AS account
    ${['reviewer', 'chair', 'author'].map(kind => `UNION SELECT sent.accepted_by FROM native_${kind}_invitation sent
        WHERE sent.draft_id = dg.draft_id AND sent.email = dg.email`).join(' ')}
    UNION SELECT acted.account_id FROM native_chair_address acted WHERE acted.draft_id = dg.draft_id AND acted.email = dg.email
    UNION SELECT helped.accepted_by FROM native_review_delegation helped WHERE helped.draft_id = dg.draft_id AND helped.email = dg.email
    UNION SELECT paper.author_id FROM native_submission paper JOIN native_submission_revision written ON written.submission_id = paper.id
        WHERE paper.draft_id = dg.draft_id AND written.author_email = dg.email
    UNION SELECT joined.account_id FROM native_submission_coauthor joined JOIN native_submission paper ON paper.id = joined.submission_id
        WHERE paper.draft_id = dg.draft_id AND joined.email = dg.email)`;

// True when the person may not help with this paper. For chairs only, and never with the reason.
const ineligible = `EXISTS (SELECT 1 FROM ${knownAccounts} kn
    WHERE ${conflictSql('s', 'kn.account', 'dg.email')} OR ${otherRole('kn.account')} OR ${helpsAnother('kn.account')})`;

const approverIsChair = `(dg.approved_by = d.lead_user_id OR EXISTS (SELECT 1 FROM native_chair_invitation cx
    WHERE cx.draft_id = dg.draft_id AND cx.accepted_by = dg.approved_by AND cx.status = 'accepted'))`;

// The invitations and papers a subreviewer has now. Every condition is checked on every read.
const subreviewerAccess = (account = '$1', email = '$2') => `FROM ${delegations}
    WHERE ${usable} AND dg.expires_at > clock_timestamp()
        AND ((dg.status = 'accepted' AND dg.accepted_by = ${account})
            OR (dg.status = 'pending' AND dg.email = ${email} AND ${approverIsChair}))
        AND NOT ${conflictSql('s', account, email)} AND NOT ${conflictSql('s', account, 'dg.email')}
        AND NOT ${otherRole(account)}`;

// Expiry is not stored when it happens. "ended" means the reviewer no longer has the paper.
const delegationStatus = `CASE WHEN dg.status IN ('proposed', 'pending', 'accepted') AND (a.revoked_at IS NOT NULL OR p.revoked_at IS NOT NULL) THEN 'ended'
    WHEN dg.status IN ('pending', 'accepted') AND dg.expires_at <= clock_timestamp() THEN 'expired'
    ELSE dg.status END`;

// Approval and acceptance both give the paper a new reader, so both start here, like a new assignment.
const holdForNewReader = (client, req, draftId, submissionId) => requireAssignable(client, { ...req, params: { draftId } }, [submissionId]);

module.exports = {
    delegations, usable, ineligible, helpsAnother, approverIsChair, subreviewerAccess, delegationStatus, holdForNewReader
};
