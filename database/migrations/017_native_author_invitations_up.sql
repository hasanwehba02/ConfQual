BEGIN;

CREATE TABLE public.native_author_invitation (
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
CREATE UNIQUE INDEX uq_native_author_email_active
    ON public.native_author_invitation (draft_id, email) WHERE status IN ('pending', 'accepted');
CREATE UNIQUE INDEX uq_native_author_account_active
    ON public.native_author_invitation (draft_id, accepted_by) WHERE status = 'accepted';
CREATE INDEX idx_native_author_email ON public.native_author_invitation (email) WHERE status = 'pending';

ALTER TABLE public.native_author_invitation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.native_author_invitation FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.native_author_invitation FROM PUBLIC, confqual_app;

DO $$
DECLARE api_role TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON public.native_author_invitation FROM %I', api_role);
        END IF;
    END LOOP;
END
$$;

COMMIT;
