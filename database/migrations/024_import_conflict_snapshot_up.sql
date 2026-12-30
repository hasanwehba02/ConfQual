BEGIN;

-- Who has a conflict with an imported paper, kept when its source is deleted or when an
-- operator corrects it. NULL never means "no conflict": it means use the live records,
-- or unknown once those are gone.
ALTER TABLE public.native_import_continuation ADD COLUMN source_conflicts TEXT[];

-- A hash of the row ID with an email or account ID, so deleted addresses are not kept.
CREATE FUNCTION public.import_conflict_key(continuation_id UUID, identity TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
    SELECT encode(sha256(convert_to(continuation_id::text || lower(trim(identity)), 'UTF8')), 'hex')
$$;

-- False when an import dropped an author or conflict row for this paper because it
-- matched no person. NULL for papers imported before this was recorded.
ALTER TABLE public.paper ADD COLUMN conflicts_complete BOOLEAN;
ALTER TABLE public.paper ALTER COLUMN conflicts_complete SET DEFAULT true;

-- One key per email and verified account of everyone with a conflict,
-- 'unknown:<participant ID>' for a person who has neither, and 'unknown:rows' if rows
-- may have been dropped. NULL if nothing is left.
CREATE FUNCTION public.import_conflict_keys(continuation_id UUID) RETURNS TEXT[]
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
        UNION ALL
        SELECT 'unknown:' || known.id FROM known WHERE known.email IS NULL AND cardinality(known.accounts) = 0
        UNION ALL
        SELECT 'unknown:rows' FROM source JOIN public.paper p
            ON p.workspace_id = source.workspace_id AND p.id = source.paper_id WHERE p.conflicts_complete IS NOT TRUE
    ) k
$$;

-- Runs before the row goes, while the authors and conflicts that cascade with it exist.
CREATE FUNCTION public.keep_import_conflicts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
    UPDATE public.native_import_continuation c SET source_conflicts = public.import_conflict_keys(c.id)
    WHERE c.workspace_id = OLD.workspace_id AND c.status IN ('nominated', 'claimed', 'linked')
        AND CASE TG_TABLE_NAME WHEN 'paper' THEN c.paper_id = OLD.id ELSE c.edition_id = OLD.id END
        -- Deleting an edition reaches its papers after some of these rows are gone, so the
        -- first record stands. With the paper already gone, the conflicts stay unknown.
        AND c.source_conflicts IS NULL
        AND EXISTS (SELECT 1 FROM public.paper p WHERE p.workspace_id = c.workspace_id AND p.id = c.paper_id);
    RETURN OLD;
END
$$;

DO $$
DECLARE api_role TEXT;
DECLARE signature TEXT;
BEGIN
    FOREACH signature IN ARRAY ARRAY['import_conflict_key(uuid, text)', 'import_conflict_keys(uuid)', 'keep_import_conflicts()'] LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', signature);
        FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
            IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
                EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM %I', signature, api_role);
            END IF;
        END LOOP;
    END LOOP;
END
$$;

CREATE TRIGGER keep_import_conflicts BEFORE DELETE ON public.paper
    FOR EACH ROW EXECUTE FUNCTION public.keep_import_conflicts();
CREATE TRIGGER keep_import_conflicts BEFORE DELETE ON public.edition
    FOR EACH ROW EXECUTE FUNCTION public.keep_import_conflicts();

COMMIT;
