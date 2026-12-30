BEGIN;

-- One row per time a conference was archived. The open row, if any, makes it read-only.
CREATE TABLE public.native_conference_archive (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    draft_id UUID NOT NULL REFERENCES public.conference_publication(draft_id) ON DELETE CASCADE,
    archived_by UUID NOT NULL,
    archived_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    reopened_by UUID,
    reopened_at TIMESTAMPTZ,
    CHECK ((reopened_by IS NULL) = (reopened_at IS NULL))
);
CREATE UNIQUE INDEX uq_native_conference_archived
    ON public.native_conference_archive (draft_id) WHERE reopened_at IS NULL;

-- Refuses any change to a row of an archived conference. The argument names the column
-- that leads to the conference. Every table with native conference data needs this trigger.
CREATE FUNCTION public.refuse_archived_write() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
    versions UUID[];
    link UUID;
    conference UUID;
BEGIN
    -- Keeping the conflicts of a deleted import is the one write an archive allows:
    -- it loses no data, and without it the imported edition could not be deleted.
    IF TG_TABLE_NAME = 'native_import_continuation' AND TG_OP = 'UPDATE' THEN
        IF to_jsonb(OLD)->'source_conflicts' = 'null'::jsonb
            AND to_jsonb(OLD) - 'source_conflicts' = to_jsonb(NEW) - 'source_conflicts' THEN
            RETURN NEW;
        END IF;
    END IF;
    IF TG_OP <> 'INSERT' THEN
        EXECUTE format('SELECT ($1).%I', TG_ARGV[0]) INTO link USING OLD;
        versions := versions || link;
    END IF;
    IF TG_OP <> 'DELETE' THEN
        EXECUTE format('SELECT ($1).%I', TG_ARGV[0]) INTO link USING NEW;
        versions := versions || link;
    END IF;
    FOREACH link IN ARRAY versions LOOP
        conference := CASE TG_ARGV[0]
            WHEN 'submission_id' THEN (SELECT s.draft_id FROM public.native_submission s WHERE s.id = link)
            WHEN 'assignment_id' THEN (SELECT a.draft_id FROM public.native_review_assignment a WHERE a.id = link)
            WHEN 'review_id' THEN (SELECT a.draft_id FROM public.native_review v
                JOIN public.native_review_assignment a ON a.id = v.assignment_id WHERE v.id = link)
            ELSE link END;
        -- Archiving holds this row FOR UPDATE, so it waits for writes already in progress
        -- and later writes wait for it. The next statement then sees the archive.
        PERFORM 1 FROM public.conference_publication p WHERE p.draft_id = conference FOR KEY SHARE;
        -- Deleting a workspace removes its row first, so the rows below it can still go.
        IF EXISTS (SELECT 1 FROM public.native_conference_archive a
            JOIN public.conference_draft d ON d.id = a.draft_id
            JOIN public.workspace w ON w.id = d.workspace_id
            WHERE a.draft_id = conference AND a.reopened_at IS NULL) THEN
            RAISE EXCEPTION 'This conference is archived.' USING ERRCODE = 'CQ001';
        END IF;
    END LOOP;
    RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
END
$$;

ALTER TABLE public.native_conference_archive ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.native_conference_archive FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.native_conference_archive FROM PUBLIC, confqual_app;
REVOKE ALL ON FUNCTION public.refuse_archived_write() FROM PUBLIC;

DO $$
DECLARE
    api_role TEXT;
    target TEXT;
    link TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON public.native_conference_archive FROM %I', api_role);
            EXECUTE format('REVOKE ALL ON FUNCTION public.refuse_archived_write() FROM %I', api_role);
        END IF;
    END LOOP;
    FOR target IN SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
        AND (c.relname LIKE 'native\_%' OR c.relname IN ('conference_draft', 'conference_publication', 'draft_track_policy'))
        AND c.relname <> 'native_conference_archive'
    LOOP
        SELECT a.attname INTO link FROM pg_attribute a
            JOIN unnest(ARRAY['draft_id', 'submission_id', 'assignment_id', 'review_id']) WITH ORDINALITY o(name, rank) ON o.name = a.attname
            WHERE a.attrelid = format('public.%I', target)::regclass AND NOT a.attisdropped ORDER BY o.rank LIMIT 1;
        IF target = 'conference_draft' THEN link := 'id'; END IF;
        IF link IS NULL THEN RAISE EXCEPTION 'Add a path from % to its conference in refuse_archived_write', target; END IF;
        EXECUTE format('CREATE TRIGGER refuse_archived_write BEFORE INSERT OR UPDATE OR DELETE ON public.%I
            FOR EACH ROW EXECUTE FUNCTION public.refuse_archived_write(%L)', target, link);
    END LOOP;
END
$$;

COMMIT;
