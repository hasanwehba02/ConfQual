BEGIN;

-- Days before the review deadline on which reviewers get an email. NULL means no automatic email.
ALTER TABLE public.native_review_deadline
    ADD COLUMN email_days_before INTEGER CHECK (email_days_before BETWEEN 1 AND 14);

-- One email tells one reviewer about all reviews due at one time. The unique key allows one that a
-- chair sends and one sent automatically. The address and the text are read when it is sent.
CREATE TABLE public.native_review_reminder_email (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    draft_id UUID NOT NULL REFERENCES public.conference_publication(draft_id) ON DELETE CASCADE,
    appointment_id UUID NOT NULL REFERENCES public.native_reviewer_appointment(id) ON DELETE CASCADE,
    deadline TIMESTAMPTZ NOT NULL,
    automatic BOOLEAN NOT NULL,
    requested_by UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    -- 'unclear': the provider may or may not have it, so it is never sent again.
    status TEXT NOT NULL DEFAULT 'waiting'
        CHECK (status IN ('waiting', 'sending', 'sent', 'unclear', 'cancelled', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    tried_at TIMESTAMPTZ,
    CHECK (automatic = (requested_by IS NULL)),
    UNIQUE (appointment_id, deadline, automatic)
);
CREATE INDEX idx_review_reminder_email_waiting ON public.native_review_reminder_email (next_attempt_at)
    WHERE status IN ('waiting', 'sending');
CREATE INDEX idx_review_reminder_email_tried ON public.native_review_reminder_email (tried_at);
CREATE INDEX idx_review_reminder_email_draft ON public.native_review_reminder_email (draft_id);
CREATE TRIGGER refuse_archived_write BEFORE INSERT OR UPDATE OR DELETE ON public.native_review_reminder_email
    FOR EACH ROW EXECUTE FUNCTION public.refuse_archived_write('draft_id');
ALTER TABLE public.native_review_reminder_email ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.native_review_reminder_email FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.native_review_reminder_email FROM PUBLIC, confqual_app;

DO $$
DECLARE api_role TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON public.native_review_reminder_email FROM %I', api_role);
        END IF;
    END LOOP;
END
$$;

COMMIT;
