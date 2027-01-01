BEGIN;

CREATE TABLE public.trusted_activation_proof (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    scope_kind TEXT NOT NULL CHECK (scope_kind IN (
        'conference_invitation',
        'native_chair_invitation',
        'native_reviewer_invitation',
        'workspace_provision',
        'support_grant'
    )),
    scope_id UUID NOT NULL,
    recipient_email TEXT NOT NULL
        CHECK (recipient_email = lower(btrim(recipient_email)) AND char_length(recipient_email) BETWEEN 3 AND 254),
    issuer_user_id UUID NOT NULL,
    proof_digest BYTEA NOT NULL UNIQUE CHECK (octet_length(proof_digest) = 32),
    expires_at TIMESTAMPTZ NOT NULL,
    claimed_by UUID,
    -- Only the sign-in session that presented the code may bind an authenticator.
    claimed_session_id UUID,
    claimed_at TIMESTAMPTZ,
    activation_expires_at TIMESTAMPTZ,
    completed_factor_id UUID,
    completed_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CHECK ((claimed_by IS NULL) = (claimed_at IS NULL)),
    CHECK ((claimed_by IS NULL) = (claimed_session_id IS NULL)),
    CHECK ((claimed_at IS NULL) = (activation_expires_at IS NULL)),
    CHECK ((completed_factor_id IS NULL) = (completed_at IS NULL)),
    CHECK (completed_at IS NULL OR claimed_at IS NOT NULL),
    CHECK (completed_at IS NULL OR revoked_at IS NULL)
);

CREATE UNIQUE INDEX uq_trusted_activation_active_scope
    ON public.trusted_activation_proof (scope_kind, scope_id, recipient_email)
    WHERE completed_at IS NULL AND revoked_at IS NULL;
CREATE INDEX idx_trusted_activation_pending_subject
    ON public.trusted_activation_proof (claimed_by, activation_expires_at)
    WHERE claimed_by IS NOT NULL AND completed_at IS NULL AND revoked_at IS NULL;

CREATE TABLE public.trusted_user_factor (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL,
    factor_id UUID NOT NULL,
    activation_proof_id UUID NOT NULL UNIQUE
        REFERENCES public.trusted_activation_proof(id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    revoked_at TIMESTAMPTZ,
    revocation_reason TEXT,
    CHECK ((revoked_at IS NULL) = (revocation_reason IS NULL)),
    CHECK (revocation_reason IS NULL OR
        (revocation_reason = lower(btrim(revocation_reason)) AND char_length(revocation_reason) BETWEEN 3 AND 100))
);
CREATE UNIQUE INDEX uq_trusted_user_factor_active_user
    ON public.trusted_user_factor (user_id) WHERE revoked_at IS NULL;
CREATE INDEX idx_trusted_user_factor_user_history
    ON public.trusted_user_factor (user_id, created_at DESC);

ALTER TABLE public.trusted_activation_proof ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trusted_activation_proof FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.trusted_activation_proof FROM PUBLIC, confqual_app;
ALTER TABLE public.trusted_user_factor ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trusted_user_factor FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.trusted_user_factor FROM PUBLIC, confqual_app;

DO $$
DECLARE api_role TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON public.trusted_activation_proof FROM %I', api_role);
            EXECUTE format('REVOKE ALL ON public.trusted_user_factor FROM %I', api_role);
        END IF;
    END LOOP;
END
$$;

COMMIT;
