BEGIN;

-- Conflict checks look up every address an account accepted an invitation with, for
-- each paper they test. The existing indexes leave out revoked invitations.
CREATE INDEX idx_native_reviewer_invitation_account
    ON public.native_reviewer_invitation (accepted_by, draft_id) WHERE accepted_by IS NOT NULL;
CREATE INDEX idx_native_chair_invitation_account
    ON public.native_chair_invitation (accepted_by, draft_id) WHERE accepted_by IS NOT NULL;
CREATE INDEX idx_native_author_invitation_account
    ON public.native_author_invitation (accepted_by, draft_id) WHERE accepted_by IS NOT NULL;

COMMIT;
