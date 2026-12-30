BEGIN;

ALTER TABLE public.conference_series
    ADD CONSTRAINT uq_conference_series_workspace_id UNIQUE (workspace_id, id);

CREATE TABLE public.conference_member (
    workspace_id UUID NOT NULL,
    conference_id INTEGER NOT NULL,
    user_id UUID NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('lead_chair', 'chair', 'viewer')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, conference_id, user_id),
    FOREIGN KEY (workspace_id, conference_id)
        REFERENCES public.conference_series (workspace_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX uq_conference_member_lead
    ON public.conference_member (workspace_id, conference_id)
    WHERE role = 'lead_chair';

CREATE INDEX idx_conference_member_user
    ON public.conference_member (user_id, conference_id);

-- A stored membership grants access only after the application enforces conference scope.
ALTER TABLE public.conference_member ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conference_member FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.conference_member FROM PUBLIC, confqual_app;

DO $$
DECLARE
    api_role TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON public.conference_member FROM %I', api_role);
        END IF;
    END LOOP;
END
$$;

COMMIT;
