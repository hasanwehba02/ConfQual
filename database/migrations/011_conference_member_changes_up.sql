BEGIN;

CREATE TABLE public.conference_member_change (
    workspace_id UUID NOT NULL,
    conference_id INTEGER NOT NULL,
    actor_user_id UUID NOT NULL,
    member_user_id UUID NOT NULL,
    previous_role TEXT NOT NULL CHECK (previous_role IN ('chair', 'viewer')),
    new_role TEXT CHECK (new_role IN ('chair', 'viewer') AND new_role <> previous_role),
    changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.conference_member_change ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conference_member_change FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.conference_member_change FROM PUBLIC, confqual_app;

DO $$
DECLARE
    api_role TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON public.conference_member_change FROM %I', api_role);
        END IF;
    END LOOP;
END
$$;

COMMIT;
