BEGIN;

ALTER TABLE public.conference_publication
    ADD UNIQUE (draft_id, research_version),
    ADD UNIQUE (draft_id, demos_version);

CREATE TABLE public.native_submission (
    id UUID PRIMARY KEY,
    draft_id UUID NOT NULL REFERENCES public.conference_publication(draft_id) ON DELETE CASCADE,
    track TEXT NOT NULL CHECK (track IN ('research', 'demos')),
    policy_version INTEGER NOT NULL,
    author_id UUID NOT NULL,
    research_version INTEGER GENERATED ALWAYS AS (CASE WHEN track = 'research' THEN policy_version END) STORED,
    demos_version INTEGER GENERATED ALWAYS AS (CASE WHEN track = 'demos' THEN policy_version END) STORED,
    FOREIGN KEY (draft_id, research_version) REFERENCES public.conference_publication(draft_id, research_version) ON DELETE CASCADE,
    FOREIGN KEY (draft_id, demos_version) REFERENCES public.conference_publication(draft_id, demos_version) ON DELETE CASCADE
);
CREATE INDEX idx_native_submission_author ON public.native_submission(author_id, draft_id, track);

-- Each uploaded file belongs to one submission. The immutable revision can
-- retain a previous file version when only paper metadata changes.
CREATE TABLE public.native_submission_file (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    submission_id UUID NOT NULL REFERENCES public.native_submission(id) ON DELETE CASCADE,
    content BYTEA NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 10485760),
    UNIQUE (submission_id, id)
);

CREATE TABLE public.native_submission_revision (
    submission_id UUID NOT NULL REFERENCES public.native_submission(id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK (version > 0),
    request_id UUID NOT NULL,
    request_hash TEXT NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    receipt_id UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    accepted_at TIMESTAMPTZ NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('submitted', 'withdrawn')),
    author_email TEXT NOT NULL CHECK (author_email = lower(author_email) AND char_length(author_email) BETWEEN 1 AND 254),
    title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
    abstract TEXT NOT NULL CHECK (char_length(abstract) BETWEEN 1 AND 10000),
    coauthors JSONB NOT NULL CHECK (jsonb_typeof(coauthors) = 'array'),
    file_id UUID,
    PRIMARY KEY (submission_id, version),
    UNIQUE (submission_id, request_id),
    FOREIGN KEY (submission_id, file_id) REFERENCES public.native_submission_file(submission_id, id)
);

CREATE TABLE public.native_submission_coauthor (
    submission_id UUID NOT NULL REFERENCES public.native_submission(id) ON DELETE CASCADE,
    email TEXT NOT NULL CHECK (email = lower(email) AND char_length(email) BETWEEN 1 AND 254),
    account_id UUID NOT NULL,
    accepted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (submission_id, email),
    UNIQUE (submission_id, account_id)
);
CREATE INDEX idx_native_submission_coauthor_account ON public.native_submission_coauthor(account_id, submission_id);

DO $$
DECLARE table_name TEXT;
DECLARE api_role TEXT;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['native_submission', 'native_submission_file', 'native_submission_revision', 'native_submission_coauthor'] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
        EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', table_name);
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
