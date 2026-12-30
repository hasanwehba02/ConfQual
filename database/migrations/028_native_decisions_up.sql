BEGIN;

-- Every change to a decision is a new version. Nothing here is visible to an
-- author until a chair releases that exact version.
CREATE TABLE public.native_decision (
    submission_id UUID NOT NULL REFERENCES public.native_submission(id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK (version > 0),
    request_id UUID NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('accept', 'reject')),
    rationale TEXT NOT NULL CHECK (char_length(rationale) BETWEEN 1 AND 10000),
    message_to_authors TEXT NOT NULL DEFAULT '' CHECK (char_length(message_to_authors) <= 10000),
    decided_by UUID NOT NULL,
    decided_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (submission_id, version),
    UNIQUE (submission_id, request_id)
);

CREATE TABLE public.native_decision_release (
    submission_id UUID NOT NULL,
    decision_version INTEGER NOT NULL,
    released_by UUID NOT NULL,
    released_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (submission_id, decision_version),
    FOREIGN KEY (submission_id, decision_version)
        REFERENCES public.native_decision(submission_id, version) ON DELETE CASCADE
);

-- The decision an author can currently see. Later phases take acceptance only from this view.
CREATE VIEW public.native_released_decision WITH (security_invoker = true) AS
SELECT DISTINCT ON (s.id) s.id AS submission_id, s.draft_id, s.track, d.version, d.outcome,
    d.message_to_authors, x.released_at
FROM public.native_decision_release x
JOIN public.native_decision d ON (d.submission_id, d.version) = (x.submission_id, x.decision_version)
JOIN public.native_submission s ON s.id = x.submission_id
ORDER BY s.id, x.decision_version DESC;

DO $$
DECLARE table_name TEXT;
DECLARE api_role TEXT;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['native_decision', 'native_decision_release'] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
        EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', table_name);
    END LOOP;
    FOREACH table_name IN ARRAY ARRAY['native_decision', 'native_decision_release', 'native_released_decision'] LOOP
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
