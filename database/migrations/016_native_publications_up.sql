BEGIN;

ALTER TABLE public.conference_draft
    ADD CONSTRAINT uq_conference_draft_identity UNIQUE (id, workspace_id, name, year);

CREATE TABLE public.conference_publication (
    draft_id UUID PRIMARY KEY,
    workspace_id UUID NOT NULL,
    name TEXT NOT NULL,
    year INTEGER NOT NULL,
    published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    research_track TEXT GENERATED ALWAYS AS ('research'::text) STORED,
    research_version INTEGER NOT NULL,
    demos_track TEXT GENERATED ALWAYS AS ('demos'::text) STORED,
    demos_version INTEGER NOT NULL,
    FOREIGN KEY (draft_id, workspace_id, name, year)
        REFERENCES public.conference_draft (id, workspace_id, name, year) ON DELETE CASCADE,
    FOREIGN KEY (draft_id, research_track, research_version)
        REFERENCES public.draft_track_policy (draft_id, track, version),
    FOREIGN KEY (draft_id, demos_track, demos_version)
        REFERENCES public.draft_track_policy (draft_id, track, version)
);
CREATE UNIQUE INDEX uq_native_publication_name_year
    ON public.conference_publication (workspace_id, lower(name), year);

ALTER TABLE public.conference_publication ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conference_publication FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.conference_publication FROM PUBLIC, confqual_app;

DO $$
DECLARE api_role TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON public.conference_publication FROM %I', api_role);
        END IF;
    END LOOP;
END
$$;

COMMIT;
