BEGIN;

-- An edition made from a conference run in ConfQual, and the submission behind each of its papers.
-- Without an ON DELETE action a conference cannot disappear and leave its edition readable.
ALTER TABLE public.edition ADD COLUMN native_draft_id UUID UNIQUE REFERENCES public.conference_draft(id);
ALTER TABLE public.paper ADD COLUMN native_submission_id UUID REFERENCES public.native_submission(id);
CREATE INDEX idx_paper_native_submission ON public.paper (native_submission_id) WHERE native_submission_id IS NOT NULL;

-- The backend lists the editions a person may not read in app.hidden_editions. For SELECT only, so
-- that emptying the workspace, which reads nothing, still removes everything. The planner takes
-- "<> 1" on a computed value to keep nearly every row, so its estimates stay as they were without
-- the policy. Other forms make it expect half of the rows, or none.
DO $$
DECLARE target RECORD;
BEGIN
    FOR target IN SELECT c.relname AS name, CASE c.relname WHEN 'edition' THEN 'id' ELSE 'edition_id' END AS edition
        FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
            AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND 'confqual_app'::regrole = ANY (p.polroles))
            AND (c.relname = 'edition' OR EXISTS (SELECT 1 FROM pg_attribute a
                WHERE a.attrelid = c.oid AND a.attname = 'edition_id' AND NOT a.attisdropped))
    LOOP
        EXECUTE format($policy$CREATE POLICY hidden_edition ON public.%I AS RESTRICTIVE FOR SELECT TO confqual_app
            USING (CASE WHEN %I = ANY (COALESCE(NULLIF(current_setting('app.hidden_editions', true), ''), '{}')::int[])
                THEN 1 ELSE 0 END <> 1)$policy$, target.name, target.edition);
    END LOOP;
END
$$;

COMMIT;
