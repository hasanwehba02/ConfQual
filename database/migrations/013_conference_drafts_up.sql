BEGIN;

CREATE TABLE public.conference_draft (
    id UUID PRIMARY KEY,
    workspace_id UUID NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE,
    lead_user_id UUID NOT NULL,
    name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 160),
    year INTEGER NOT NULL CHECK (year BETWEEN 1900 AND 9999),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_conference_draft_lead ON public.conference_draft (lead_user_id, created_at);

ALTER TABLE public.conference_draft ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conference_draft FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.conference_draft FROM PUBLIC, confqual_app;

DO $$
DECLARE
    api_role TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON public.conference_draft FROM %I', api_role);
        END IF;
    END LOOP;
END
$$;

COMMIT;
