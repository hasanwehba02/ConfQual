BEGIN;

-- Who accepted which text of the AI-use policy. A changed text gets a new version and is asked again.
CREATE TABLE public.ai_use_policy_acceptance (
    user_id UUID NOT NULL,
    policy_version INTEGER NOT NULL CHECK (policy_version > 0),
    accepted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (user_id, policy_version)
);
ALTER TABLE public.ai_use_policy_acceptance ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_use_policy_acceptance FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.ai_use_policy_acceptance FROM PUBLIC, confqual_app;

DO $$
DECLARE api_role TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON public.ai_use_policy_acceptance FROM %I', api_role);
        END IF;
    END LOOP;
END
$$;

COMMIT;
