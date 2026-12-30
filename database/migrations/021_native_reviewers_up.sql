BEGIN;

ALTER TABLE public.native_submission ADD CONSTRAINT uq_native_submission_scope
    UNIQUE (id, draft_id, track);

CREATE TABLE public.native_reviewer_invitation (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    draft_id UUID NOT NULL REFERENCES public.conference_publication(draft_id) ON DELETE CASCADE,
    track TEXT NOT NULL CHECK (track IN ('research', 'demos')),
    email TEXT NOT NULL CHECK (email = lower(email) AND char_length(email) BETWEEN 3 AND 254),
    invited_by UUID NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked', 'expired', 'declined')),
    expires_at TIMESTAMPTZ NOT NULL,
    accepted_by UUID,
    resolved_at TIMESTAMPTZ,
    CHECK (status <> 'accepted' OR accepted_by IS NOT NULL),
    CHECK (status IN ('accepted', 'revoked') OR accepted_by IS NULL),
    CHECK ((status = 'pending') = (resolved_at IS NULL)),
    UNIQUE (id, draft_id, track, accepted_by)
);
CREATE UNIQUE INDEX uq_native_reviewer_invite_pending
    ON public.native_reviewer_invitation (draft_id, track, email) WHERE status = 'pending';
CREATE UNIQUE INDEX uq_native_reviewer_invite_account
    ON public.native_reviewer_invitation (draft_id, track, accepted_by) WHERE status = 'accepted';

CREATE TABLE public.native_reviewer_appointment (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    draft_id UUID NOT NULL REFERENCES public.conference_publication(draft_id) ON DELETE CASCADE,
    track TEXT NOT NULL CHECK (track IN ('research', 'demos')),
    reviewer_id UUID NOT NULL,
    invitation_id UUID NOT NULL UNIQUE REFERENCES public.native_reviewer_invitation(id) ON DELETE CASCADE,
    accepted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    revoked_at TIMESTAMPTZ,
    UNIQUE (id, draft_id, track),
    FOREIGN KEY (invitation_id, draft_id, track, reviewer_id)
        REFERENCES public.native_reviewer_invitation(id, draft_id, track, accepted_by)
        DEFERRABLE INITIALLY DEFERRED
);
CREATE UNIQUE INDEX uq_native_reviewer_active
    ON public.native_reviewer_appointment (draft_id, track, reviewer_id) WHERE revoked_at IS NULL;

CREATE TABLE public.native_review_assignment (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    draft_id UUID NOT NULL,
    track TEXT NOT NULL CHECK (track IN ('research', 'demos')),
    submission_id UUID NOT NULL,
    appointment_id UUID NOT NULL,
    assigned_by UUID NOT NULL,
    assigned_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    revoked_at TIMESTAMPTZ,
    FOREIGN KEY (submission_id, draft_id, track)
        REFERENCES public.native_submission(id, draft_id, track) ON DELETE CASCADE,
    FOREIGN KEY (appointment_id, draft_id, track)
        REFERENCES public.native_reviewer_appointment(id, draft_id, track) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_native_review_assignment_active
    ON public.native_review_assignment (submission_id, appointment_id) WHERE revoked_at IS NULL;
CREATE INDEX idx_native_review_assignment_reviewer
    ON public.native_review_assignment (appointment_id, assigned_at) WHERE revoked_at IS NULL;

DO $$
DECLARE table_name TEXT;
DECLARE api_role TEXT;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['native_reviewer_invitation', 'native_reviewer_appointment', 'native_review_assignment'] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
        EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', table_name);
        EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, confqual_app', table_name);
        FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
            IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
                EXECUTE format('REVOKE ALL ON public.%I FROM %I', table_name, api_role);
            END IF;
        END LOOP;
    END LOOP;
END
$$;

COMMIT;
