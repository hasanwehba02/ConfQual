BEGIN;

CREATE TABLE public.native_chair_invitation (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    draft_id UUID NOT NULL REFERENCES public.conference_publication(draft_id) ON DELETE CASCADE,
    email TEXT NOT NULL CHECK (email = lower(email) AND char_length(email) BETWEEN 1 AND 254),
    invited_by UUID NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
    accepted_by UUID,
    resolved_at TIMESTAMPTZ,
    CHECK (status <> 'accepted' OR accepted_by IS NOT NULL),
    CHECK (status IN ('accepted', 'revoked') OR accepted_by IS NULL),
    CHECK ((status = 'pending') = (resolved_at IS NULL))
);
CREATE UNIQUE INDEX uq_native_chair_email_active
    ON public.native_chair_invitation (draft_id, email) WHERE status IN ('pending', 'accepted');
CREATE UNIQUE INDEX uq_native_chair_account_active
    ON public.native_chair_invitation (draft_id, accepted_by) WHERE status = 'accepted';

CREATE TABLE public.native_submission_conflict (
    submission_id UUID NOT NULL REFERENCES public.native_submission(id) ON DELETE CASCADE,
    account_id UUID NOT NULL,
    declared_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (submission_id, account_id)
);
INSERT INTO public.native_submission_conflict (submission_id, account_id, declared_at)
SELECT submission_id, account_id, accepted_at FROM public.native_submission_coauthor;

DO $$
DECLARE table_name TEXT;
DECLARE api_role TEXT;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['native_chair_invitation', 'native_submission_conflict'] LOOP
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
