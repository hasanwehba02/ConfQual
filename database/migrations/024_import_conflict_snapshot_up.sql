BEGIN;

-- Who had a conflict with an imported paper, kept when its source is deleted. Each
-- entry is a hash of the row ID and email, so deleted addresses are not retained.
-- NULL means nothing was recorded, which must never be read as "no conflict".
ALTER TABLE public.native_import_continuation ADD COLUMN source_conflicts TEXT[];

-- Runs before the row goes, while the authors and conflicts that cascade with it
-- still exist. The rules match importedConflict in backend/services/importedConflict.js.
CREATE FUNCTION public.keep_import_conflicts() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
    UPDATE public.native_import_continuation c SET source_conflicts = (
        -- Stays NULL if nobody is left, or if anyone with a conflict has no email.
        SELECT CASE WHEN bool_and(COALESCE(trim(r.email), '') <> '') THEN
            array_agg(DISTINCT encode(sha256(convert_to(c.id::text || lower(trim(r.email)), 'UTF8')), 'hex')) END
        FROM public.participant person
        JOIN public.researcher r ON (r.workspace_id, r.id) = (person.workspace_id, person.researcher_id)
        WHERE person.workspace_id = c.workspace_id AND person.edition_id = c.edition_id
            AND (
                EXISTS (SELECT 1 FROM public.paper_author_new a WHERE a.workspace_id = c.workspace_id
                    AND a.paper_id = c.paper_id AND a.participant_id = person.id)
                OR EXISTS (SELECT 1 FROM public.conflict x WHERE x.workspace_id = c.workspace_id
                    AND x.paper_id = c.paper_id AND x.participant_id = person.id)
                OR EXISTS (SELECT 1 FROM public.person_conflict pc
                    JOIN public.paper_author_new a ON a.workspace_id = pc.workspace_id
                        AND a.participant_id = pc.author_participant_id AND a.paper_id = c.paper_id
                    WHERE pc.workspace_id = c.workspace_id AND pc.edition_id = c.edition_id
                        AND pc.evaluator_participant_id = person.id)
            ))
    WHERE c.workspace_id = OLD.workspace_id AND c.status IN ('nominated', 'claimed', 'linked')
        AND CASE TG_TABLE_NAME WHEN 'paper' THEN c.paper_id = OLD.id ELSE c.edition_id = OLD.id END
        -- Deleting an edition reaches its papers after some of these rows are gone, so the
        -- first record stands. With the paper already gone, the conflicts stay unknown.
        AND c.source_conflicts IS NULL
        AND EXISTS (SELECT 1 FROM public.paper p WHERE p.workspace_id = c.workspace_id AND p.id = c.paper_id);
    RETURN OLD;
END
$$;
REVOKE ALL ON FUNCTION public.keep_import_conflicts() FROM PUBLIC;
DO $$
DECLARE api_role TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON FUNCTION public.keep_import_conflicts() FROM %I', api_role);
        END IF;
    END LOOP;
END
$$;

CREATE TRIGGER keep_import_conflicts BEFORE DELETE ON public.paper
    FOR EACH ROW EXECUTE FUNCTION public.keep_import_conflicts();
CREATE TRIGGER keep_import_conflicts BEFORE DELETE ON public.edition
    FOR EACH ROW EXECUTE FUNCTION public.keep_import_conflicts();

COMMIT;
