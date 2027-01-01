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
    submission_version INTEGER, -- the paper version decided on; the application always sets it
    decided_email TEXT, -- the decider's address then: imported conflicts name people by address
    PRIMARY KEY (submission_id, version),
    UNIQUE (submission_id, request_id)
);

CREATE TABLE public.native_decision_release (
    submission_id UUID NOT NULL,
    decision_version INTEGER NOT NULL,
    released_by UUID NOT NULL,
    released_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    content JSONB, -- exactly what the author sees, frozen so later review edits stay private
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

-- Append-only discussion between eligible chairs and reviewers who submitted their review.
CREATE TABLE public.native_discussion_message (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    submission_id UUID NOT NULL REFERENCES public.native_submission(id) ON DELETE CASCADE,
    author_id UUID NOT NULL,
    author_role TEXT NOT NULL CHECK (author_role IN ('chair', 'reviewer')),
    request_id UUID NOT NULL,
    body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 10000),
    posted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (submission_id, author_id, request_id)
);
CREATE INDEX idx_native_discussion_message ON public.native_discussion_message (submission_id, posted_at);

-- Optional stages. No row means the stage is off. Every change is a new version, so the
-- history stays; the latest version applies, and empty dates turn the stage off.
CREATE TABLE public.native_stage_window (
    draft_id UUID NOT NULL REFERENCES public.conference_publication(draft_id) ON DELETE CASCADE,
    track TEXT NOT NULL CHECK (track IN ('research', 'demos')),
    stage TEXT NOT NULL CHECK (stage IN ('rebuttal', 'meta_review')),
    version INTEGER NOT NULL CHECK (version > 0),
    opens_at TIMESTAMPTZ,
    closes_at TIMESTAMPTZ,
    set_by UUID NOT NULL,
    set_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (draft_id, track, stage, version),
    CHECK ((opens_at IS NULL) = (closes_at IS NULL)),
    CHECK (closes_at > opens_at)
);

-- What people write during a stage: the author's rebuttal, or the chairs' meta-review.
CREATE TABLE public.native_stage_entry (
    submission_id UUID NOT NULL REFERENCES public.native_submission(id) ON DELETE CASCADE,
    stage TEXT NOT NULL CHECK (stage IN ('rebuttal', 'meta_review')),
    version INTEGER NOT NULL CHECK (version > 0),
    request_id UUID NOT NULL,
    body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 10000),
    written_by UUID NOT NULL,
    written_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (submission_id, stage, version),
    UNIQUE (submission_id, stage, request_id)
);

-- Notifications wait here. Nothing sends them: 'held' is the only status until delivery is approved.
CREATE TABLE public.native_notification_outbox (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    submission_id UUID NOT NULL,
    decision_version INTEGER NOT NULL,
    recipient_id UUID NOT NULL,
    email TEXT NOT NULL CHECK (email = lower(email) AND char_length(email) BETWEEN 1 AND 254),
    template TEXT NOT NULL CHECK (template IN ('decision_released', 'decision_updated')),
    variables JSONB NOT NULL CHECK (jsonb_typeof(variables) = 'object'),
    status TEXT NOT NULL DEFAULT 'held' CHECK (status = 'held'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (submission_id, decision_version, recipient_id),
    FOREIGN KEY (submission_id, decision_version)
        REFERENCES public.native_decision_release(submission_id, decision_version) ON DELETE CASCADE
);

DO $$
DECLARE table_name TEXT;
DECLARE api_role TEXT;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['native_decision', 'native_decision_release', 'native_discussion_message',
        'native_stage_window', 'native_stage_entry', 'native_notification_outbox'] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
        EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', table_name);
    END LOOP;
    FOREACH table_name IN ARRAY ARRAY['native_decision', 'native_decision_release', 'native_released_decision',
        'native_discussion_message', 'native_stage_window', 'native_stage_entry', 'native_notification_outbox'] LOOP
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
