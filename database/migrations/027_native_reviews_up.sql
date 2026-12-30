BEGIN;

-- One review per assignment. The working draft is private to its reviewer; only
-- submitted revisions are visible to anyone else.
CREATE TABLE public.native_review (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    assignment_id UUID NOT NULL UNIQUE REFERENCES public.native_review_assignment(id) ON DELETE CASCADE,
    draft JSONB CHECK (draft IS NULL OR jsonb_typeof(draft) = 'object'),
    draft_version INTEGER NOT NULL DEFAULT 0 CHECK (draft_version >= 0),
    draft_saved_at TIMESTAMPTZ
);

CREATE TABLE public.native_review_revision (
    review_id UUID NOT NULL REFERENCES public.native_review(id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK (version > 0),
    request_id UUID NOT NULL,
    form_version INTEGER NOT NULL CHECK (form_version > 0),
    submission_version INTEGER NOT NULL CHECK (submission_version > 0),
    recommendation INTEGER NOT NULL CHECK (recommendation BETWEEN -3 AND 3),
    confidence INTEGER NOT NULL CHECK (confidence BETWEEN 1 AND 5),
    comments_to_authors TEXT NOT NULL CHECK (char_length(comments_to_authors) BETWEEN 1 AND 20000),
    comments_to_chairs TEXT NOT NULL DEFAULT '' CHECK (char_length(comments_to_chairs) <= 20000),
    submitted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (review_id, version),
    UNIQUE (review_id, request_id)
);

-- No row means the chair has not set a review deadline, so reviewing stays open.
CREATE TABLE public.native_review_deadline (
    draft_id UUID NOT NULL REFERENCES public.conference_publication(draft_id) ON DELETE CASCADE,
    track TEXT NOT NULL CHECK (track IN ('research', 'demos')),
    deadline TIMESTAMPTZ NOT NULL,
    set_by UUID NOT NULL,
    set_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (draft_id, track)
);

-- Extra time for one assignment. It only ever adds to the track deadline.
-- A reviewer is reminded at most once for each deadline.
ALTER TABLE public.native_review_assignment
    ADD COLUMN extended_until TIMESTAMPTZ,
    ADD COLUMN reminded_at TIMESTAMPTZ,
    ADD COLUMN reminded_deadline TIMESTAMPTZ;

-- Set by the reviewer. A NULL capacity means no limit.
ALTER TABLE public.native_reviewer_appointment
    ADD COLUMN available BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN capacity INTEGER CHECK (capacity BETWEEN 0 AND 100),
    ADD COLUMN expertise TEXT NOT NULL DEFAULT '' CHECK (char_length(expertise) <= 1000);

-- Bidding shows every reviewer of a track its titles and abstracts, so it stays off until a
-- chair opens it. A row means it is open.
CREATE TABLE public.native_review_bidding (
    draft_id UUID NOT NULL REFERENCES public.conference_publication(draft_id) ON DELETE CASCADE,
    track TEXT NOT NULL CHECK (track IN ('research', 'demos')),
    opened_by UUID NOT NULL,
    opened_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (draft_id, track)
);

CREATE TABLE public.native_review_bid (
    appointment_id UUID NOT NULL REFERENCES public.native_reviewer_appointment(id) ON DELETE CASCADE,
    submission_id UUID NOT NULL REFERENCES public.native_submission(id) ON DELETE CASCADE,
    bid TEXT NOT NULL CHECK (bid IN ('want', 'can', 'avoid')),
    PRIMARY KEY (appointment_id, submission_id)
);

-- A conflict a reviewer is unsure about. It blocks new assignments until a chair decides.
-- Confirming it adds the reviewer to native_submission_conflict.
CREATE TABLE public.native_possible_conflict (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    submission_id UUID NOT NULL REFERENCES public.native_submission(id) ON DELETE CASCADE,
    reviewer_id UUID NOT NULL,
    reason TEXT NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 1000),
    raised_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    resolution TEXT CHECK (resolution IN ('confirmed', 'dismissed')),
    resolved_by UUID,
    resolved_at TIMESTAMPTZ,
    CHECK ((resolution IS NULL) = (resolved_by IS NULL) AND (resolution IS NULL) = (resolved_at IS NULL))
);
CREATE UNIQUE INDEX uq_native_possible_conflict_open
    ON public.native_possible_conflict (submission_id, reviewer_id) WHERE resolution IS NULL;

-- Latest submitted revision of each review. Later phases read reviews through this view.
-- LATERAL, not DISTINCT ON: it lets a lookup by assignment or paper use the indexes instead of
-- sorting every review first.
CREATE VIEW public.native_submitted_review WITH (security_invoker = true) AS
SELECT v.id AS review_id, a.id AS assignment_id, a.submission_id, a.draft_id, a.track,
    p.reviewer_id, a.revoked_at AS assignment_revoked_at, r.version, r.form_version, r.submission_version,
    r.recommendation, r.confidence, r.comments_to_authors, r.comments_to_chairs, r.submitted_at
FROM public.native_review v
JOIN public.native_review_assignment a ON a.id = v.assignment_id
JOIN public.native_reviewer_appointment p ON p.id = a.appointment_id
JOIN LATERAL (SELECT * FROM public.native_review_revision WHERE review_id = v.id
    ORDER BY version DESC LIMIT 1) r ON true;

DO $$
DECLARE table_name TEXT;
DECLARE api_role TEXT;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['native_review', 'native_review_revision', 'native_review_deadline',
        'native_review_bidding', 'native_review_bid', 'native_possible_conflict'] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
        EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', table_name);
    END LOOP;
    FOREACH table_name IN ARRAY ARRAY['native_review', 'native_review_revision', 'native_review_deadline',
        'native_review_bidding', 'native_review_bid', 'native_possible_conflict', 'native_submitted_review'] LOOP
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
