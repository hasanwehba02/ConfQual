const { AppError } = require('../utils/appError');

// SQL conditions that are true when `actor` lost access after invitation `i` was
// sent. They match on the account, not the email, because a member can change
// their address between the invitation and the decision.
const staleConferenceInvitation = (i, actor) => `EXISTS (
    SELECT 1 FROM public.conference_member_change c
    WHERE (c.workspace_id, c.conference_id) = (${i}.workspace_id, ${i}.conference_id)
      AND c.member_user_id = ${actor} AND c.new_role IS DISTINCT FROM 'chair'
      AND c.changed_at >= ${i}.created_at)`;

const staleAuthorInvitation = (i, actor) => `EXISTS (
    SELECT 1 FROM public.native_author_invitation past
    WHERE past.draft_id = ${i}.draft_id AND past.accepted_by = ${actor}
      AND past.status = 'revoked' AND past.resolved_at >= ${i}.created_at)`;

const staleChairInvitation = (i, actor) => `EXISTS (
    SELECT 1 FROM public.native_chair_invitation past
    WHERE past.draft_id = ${i}.draft_id AND past.accepted_by = ${actor}
      AND past.status = 'revoked' AND past.resolved_at >= ${i}.created_at)`;

// Covers every track: a revocation also cancels older invitations to other tracks.
const staleReviewerInvitation = (i, actor) => `EXISTS (
    SELECT 1 FROM public.native_reviewer_appointment past
    WHERE past.draft_id = ${i}.draft_id AND past.reviewer_id = ${actor}
      AND past.revoked_at >= ${i}.created_at)`;

const staleInvitationError = () => new AppError(
    'This invitation was sent before your access changed. Ask the chair for a new one.', 409);

module.exports = {
    staleConferenceInvitation, staleAuthorInvitation, staleChairInvitation, staleReviewerInvitation, staleInvitationError
};
