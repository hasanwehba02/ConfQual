BEGIN;

CREATE TABLE public.conference_invitation (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL,
    conference_id INTEGER NOT NULL,
    email TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('chair', 'viewer')),
    invited_by UUID NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + INTERVAL '7 days'),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
    accepted_by UUID,
    resolved_at TIMESTAMPTZ,
    CHECK ((status = 'accepted') = (accepted_by IS NOT NULL)),
    CHECK ((status = 'pending') = (resolved_at IS NULL)),
    FOREIGN KEY (workspace_id, conference_id)
        REFERENCES public.conference_series (workspace_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_pending_conference_invite
    ON public.conference_invitation (workspace_id, conference_id, email) WHERE status = 'pending';
CREATE INDEX idx_pending_invite_email
    ON public.conference_invitation (email) WHERE status = 'pending';

ALTER TABLE public.conference_invitation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conference_invitation FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.conference_invitation FROM PUBLIC, confqual_app;
DO $$
DECLARE api_role TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON public.conference_invitation FROM %I', api_role);
        END IF;
    END LOOP;
END
$$;
COMMIT;
