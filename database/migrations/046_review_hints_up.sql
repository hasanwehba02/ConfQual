BEGIN;

-- Which AI tools the reviewer used, if any. Only chairs see it.
ALTER TABLE public.native_review_revision
    ADD COLUMN ai_use TEXT NOT NULL DEFAULT '' CHECK (char_length(ai_use) <= 1000);
CREATE OR REPLACE VIEW public.native_submitted_review WITH (security_invoker = true) AS
SELECT v.id AS review_id, a.id AS assignment_id, a.submission_id, a.draft_id, a.track,
    p.reviewer_id, a.revoked_at AS assignment_revoked_at, r.version, r.form_version, r.submission_version,
    r.recommendation, r.confidence, r.comments_to_authors, r.comments_to_chairs, r.submitted_at, r.ai_use
FROM public.native_review v
JOIN public.native_review_assignment a ON a.id = v.assignment_id
JOIN public.native_reviewer_appointment p ON p.id = a.appointment_id
JOIN LATERAL (SELECT * FROM public.native_review_revision WHERE review_id = v.id
    ORDER BY version DESC LIMIT 1) r ON true;

-- When a review gets a hint before it is submitted. 0 turns a rule off, no row means the defaults.
CREATE TABLE public.native_review_hint_rule (
    draft_id UUID NOT NULL REFERENCES public.conference_publication(draft_id) ON DELETE CASCADE,
    track TEXT NOT NULL CHECK (track IN ('research', 'demos')),
    min_words INTEGER NOT NULL CHECK (min_words BETWEEN 0 AND 2000),
    strong_score_words INTEGER NOT NULL CHECK (strong_score_words BETWEEN 0 AND 2000),
    set_by UUID NOT NULL,
    set_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (draft_id, track)
);
CREATE TRIGGER refuse_archived_write BEFORE INSERT OR UPDATE OR DELETE ON public.native_review_hint_rule
    FOR EACH ROW EXECUTE FUNCTION public.refuse_archived_write('draft_id');
ALTER TABLE public.native_review_hint_rule ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.native_review_hint_rule FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.native_review_hint_rule FROM PUBLIC, confqual_app;

DO $$
DECLARE api_role TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON public.native_review_hint_rule FROM %I', api_role);
        END IF;
    END LOOP;
END
$$;

COMMIT;
