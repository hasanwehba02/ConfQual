BEGIN;

CREATE TABLE public.draft_track_policy (
    draft_id UUID NOT NULL REFERENCES public.conference_draft(id) ON DELETE CASCADE,
    track TEXT NOT NULL CHECK (track IN ('research', 'demos')),
    version INTEGER NOT NULL CHECK (version > 0),
    deadline TIMESTAMPTZ NOT NULL,
    time_zone TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (draft_id, track, version)
);

ALTER TABLE public.draft_track_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.draft_track_policy FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.draft_track_policy FROM PUBLIC, confqual_app;

DO $$
DECLARE
    api_role TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON public.draft_track_policy FROM %I', api_role);
        END IF;
    END LOOP;
END
$$;

COMMIT;
