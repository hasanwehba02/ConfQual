BEGIN;

-- A published policy stays frozen, so receipts and submissions keep the exact policy
-- revision they were accepted under. A lead chair can only move its deadline later, and
-- every extension is kept.
CREATE TABLE public.native_deadline_extension (
    draft_id UUID NOT NULL REFERENCES public.conference_publication(draft_id) ON DELETE CASCADE,
    track TEXT NOT NULL CHECK (track IN ('research', 'demos')),
    version INTEGER NOT NULL CHECK (version > 0),
    previous_deadline TIMESTAMPTZ NOT NULL,
    deadline TIMESTAMPTZ NOT NULL,
    extended_by UUID NOT NULL,
    extended_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (draft_id, track, version),
    CHECK (deadline > previous_deadline)
);

-- The policy in force on each published track. Read the submission deadline from here.
CREATE VIEW public.native_published_track WITH (security_invoker = true) AS
SELECT p.draft_id, t.track, t.version, t.time_zone, t.template,
    COALESCE(x.deadline, t.deadline) AS deadline
FROM public.conference_publication p
JOIN public.draft_track_policy t ON t.draft_id = p.draft_id
    AND t.version = CASE t.track WHEN 'research' THEN p.research_version ELSE p.demos_version END
LEFT JOIN LATERAL (SELECT deadline FROM public.native_deadline_extension e
    WHERE (e.draft_id, e.track) = (t.draft_id, t.track) ORDER BY e.version DESC LIMIT 1) x ON true;

ALTER TABLE public.native_deadline_extension ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.native_deadline_extension FORCE ROW LEVEL SECURITY;

DO $$
DECLARE table_name TEXT;
DECLARE api_role TEXT;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['native_deadline_extension', 'native_published_track'] LOOP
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
