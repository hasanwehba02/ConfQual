BEGIN;

-- Workbook rows that name an author or a conflict but match no person. Without a paper, the row
-- has no usable submission number and may concern every paper of the edition.
CREATE TABLE public.import_unmatched_row (
    id BIGSERIAL PRIMARY KEY,
    workspace_id UUID NOT NULL DEFAULT public.confqual_current_workspace_id() REFERENCES public.workspace(id) ON DELETE CASCADE,
    edition_id INTEGER NOT NULL REFERENCES public.edition(id) ON DELETE CASCADE,
    paper_id INTEGER REFERENCES public.paper(id) ON DELETE CASCADE,
    sheet TEXT,
    row_number INTEGER,
    member_number TEXT CHECK (char_length(member_number) <= 100)
);
CREATE INDEX idx_import_unmatched_row_paper ON public.import_unmatched_row (paper_id);
CREATE INDEX idx_import_unmatched_row_edition ON public.import_unmatched_row (edition_id);
-- Papers already marked incomplete: the row is not known, so a chair compares the whole paper.
INSERT INTO public.import_unmatched_row (workspace_id, edition_id, paper_id)
    SELECT workspace_id, edition_id, id FROM public.paper WHERE conflicts_complete IS FALSE;

-- A chair's answer to who a row, or a person without an email, stands for. Nothing is changed or
-- removed, only undone, so the table is also the log. Without emails it says "nobody here". An
-- answer counts only once a second chair has confirmed it: otherwise a chair who is meant could
-- open the paper alone by naming somebody else.
CREATE TABLE public.import_conflict_answer (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    draft_id UUID REFERENCES public.conference_draft(id) ON DELETE SET NULL,
    edition_id INTEGER NOT NULL REFERENCES public.edition(id) ON DELETE CASCADE,
    row_id BIGINT REFERENCES public.import_unmatched_row(id) ON DELETE CASCADE,
    participant_id INTEGER REFERENCES public.participant(id) ON DELETE CASCADE,
    emails TEXT[],
    reason TEXT CHECK (char_length(btrim(reason)) BETWEEN 1 AND 1000),
    answered_by UUID NOT NULL,
    answered_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    confirmed_by UUID,
    confirmed_at TIMESTAMPTZ,
    undone_by UUID,
    undone_at TIMESTAMPTZ,
    CHECK (num_nonnulls(row_id, participant_id) = 1),
    CHECK (cardinality(emails) BETWEEN 1 AND 20),
    CHECK (emails IS NOT NULL OR reason IS NOT NULL),
    CHECK ((confirmed_by IS NULL) = (confirmed_at IS NULL)),
    CHECK ((undone_by IS NULL) = (undone_at IS NULL)),
    CHECK (confirmed_by IS NULL OR confirmed_by <> answered_by)
);
CREATE UNIQUE INDEX uq_import_conflict_answer_row ON public.import_conflict_answer (row_id) WHERE undone_at IS NULL;
CREATE UNIQUE INDEX uq_import_conflict_answer_person ON public.import_conflict_answer (participant_id) WHERE undone_at IS NULL;
CREATE INDEX idx_import_conflict_answer_draft ON public.import_conflict_answer (draft_id);
CREATE INDEX idx_import_conflict_answer_edition ON public.import_conflict_answer (edition_id);

-- The answers that count now.
CREATE VIEW public.import_conflict_settled WITH (security_invoker = true) AS
    SELECT id, edition_id, row_id, participant_id, emails FROM public.import_conflict_answer
    WHERE undone_at IS NULL AND confirmed_at IS NOT NULL;

-- True when nothing the import dropped for this paper is still open. A paper imported before
-- dropped rows were recorded (NULL) has no list to check, so it stays open.
CREATE FUNCTION public.import_rows_settled(checked_paper INTEGER) RETURNS BOOLEAN
LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
    SELECT COALESCE((SELECT p.conflicts_complete OR (p.conflicts_complete IS FALSE
            AND EXISTS (SELECT 1 FROM public.import_unmatched_row x
                WHERE x.edition_id = p.edition_id AND (x.paper_id = p.id OR x.paper_id IS NULL))
            AND NOT EXISTS (SELECT 1 FROM public.import_unmatched_row x
                WHERE x.edition_id = p.edition_id AND (x.paper_id = p.id OR x.paper_id IS NULL)
                    AND NOT EXISTS (SELECT 1 FROM public.import_conflict_settled s WHERE s.row_id = x.id)))
        FROM public.paper p WHERE p.id = checked_paper), false)
$$;

-- As in migration 024, with the answers taken into account.
CREATE OR REPLACE FUNCTION public.import_conflict_keys(continuation_id UUID) RETURNS TEXT[]
LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
    WITH source AS (
        SELECT c.id, c.workspace_id, c.edition_id, c.paper_id
        FROM public.native_import_continuation c WHERE c.id = continuation_id
    ), author AS (
        SELECT a.participant_id FROM source JOIN public.paper_author_new a
            ON a.workspace_id = source.workspace_id AND a.paper_id = source.paper_id
    ), involved AS (
        SELECT participant_id FROM author
        UNION SELECT x.participant_id FROM source JOIN public.conflict x
            ON x.workspace_id = source.workspace_id AND x.paper_id = source.paper_id
        UNION SELECT pc.evaluator_participant_id FROM source CROSS JOIN author JOIN public.person_conflict pc
            ON pc.workspace_id = source.workspace_id AND pc.edition_id = source.edition_id
            AND pc.author_participant_id = author.participant_id
    ), known AS (
        SELECT person.id, NULLIF(NULLIF(lower(trim(r.email)), ''), 'hidden') AS email, ARRAY(
            -- Claiming an imported paper proved that this account owns the author's email.
            SELECT claim.claimed_by::text FROM public.participant claimant
            JOIN public.native_import_continuation claim ON claim.participant_id = claimant.id
            WHERE claimant.researcher_id = r.id AND claim.workspace_id = source.workspace_id
                AND claim.status IN ('claimed', 'linked')) AS accounts
        FROM source CROSS JOIN involved
        JOIN public.participant person ON person.id = involved.participant_id
            AND person.workspace_id = source.workspace_id AND person.edition_id = source.edition_id
        JOIN public.researcher r ON (r.workspace_id, r.id) = (person.workspace_id, person.researcher_id)
    )
    SELECT array_agg(k.key) FROM (
        SELECT public.import_conflict_key(source.id, identity) AS key
        FROM source CROSS JOIN known CROSS JOIN unnest(known.accounts || known.email) identity WHERE identity IS NOT NULL
        UNION
        SELECT public.import_conflict_key(source.id, named.email)
        FROM source JOIN public.import_conflict_settled s ON s.edition_id = source.edition_id
        LEFT JOIN public.import_unmatched_row x ON x.id = s.row_id
        CROSS JOIN LATERAL unnest(s.emails) named(email)
        WHERE x.paper_id = source.paper_id OR (x.id IS NOT NULL AND x.paper_id IS NULL)
            OR s.participant_id IN (SELECT participant_id FROM involved)
        UNION
        SELECT 'unknown:' || known.id FROM known WHERE known.email IS NULL AND cardinality(known.accounts) = 0
            AND NOT EXISTS (SELECT 1 FROM public.import_conflict_settled s WHERE s.participant_id = known.id)
        UNION
        SELECT 'unknown:rows' FROM source JOIN public.paper p
            ON p.workspace_id = source.workspace_id AND p.id = source.paper_id WHERE NOT public.import_rows_settled(p.id)
    ) k
$$;

ALTER TABLE public.import_unmatched_row ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_unmatched_row FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON public.import_unmatched_row FOR ALL TO confqual_app
    USING (workspace_id = public.confqual_current_workspace_id())
    WITH CHECK (workspace_id = public.confqual_current_workspace_id());
ALTER TABLE public.import_conflict_answer ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_conflict_answer FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.import_unmatched_row, public.import_conflict_answer, public.import_conflict_settled FROM PUBLIC, confqual_app;
REVOKE ALL ON FUNCTION public.import_rows_settled(INTEGER) FROM PUBLIC;

DO $$
DECLARE api_role TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON public.import_unmatched_row, public.import_conflict_answer, public.import_conflict_settled FROM %I', api_role);
            EXECUTE format('REVOKE ALL ON SEQUENCE public.import_unmatched_row_id_seq FROM %I', api_role);
            EXECUTE format('REVOKE ALL ON FUNCTION public.import_rows_settled(INTEGER) FROM %I', api_role);
        END IF;
    END LOOP;
END
$$;
-- An import records rows. Only the chair pages, which run without this role, read or answer them.
GRANT SELECT, INSERT, DELETE ON public.import_unmatched_row TO confqual_app;
GRANT USAGE ON SEQUENCE public.import_unmatched_row_id_seq TO confqual_app;

COMMIT;
