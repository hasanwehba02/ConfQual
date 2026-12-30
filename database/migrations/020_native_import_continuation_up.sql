BEGIN;

ALTER TABLE public.conference_publication ADD UNIQUE (draft_id, workspace_id, year);
ALTER TABLE public.native_submission ADD UNIQUE (id, draft_id, track, author_id);

-- Legacy IDs are retained as provenance snapshots so deleting a historical
-- edition cannot silently erase a confirmed link or block the legacy deletion.
CREATE TABLE public.native_import_continuation (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    draft_id UUID NOT NULL,
    workspace_id UUID NOT NULL,
    year INTEGER NOT NULL,
    edition_id INTEGER NOT NULL,
    paper_id INTEGER NOT NULL,
    source_submission_id INTEGER,
    participant_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    track TEXT NOT NULL CHECK (track IN ('research', 'demos')),
    nominated_email TEXT NOT NULL CHECK (nominated_email = lower(nominated_email) AND char_length(nominated_email) BETWEEN 1 AND 254),
    nominated_by UUID NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    expires_at TIMESTAMPTZ NOT NULL,
    status TEXT NOT NULL DEFAULT 'nominated' CHECK (status IN ('nominated', 'claimed', 'linked', 'revoked', 'expired')),
    claimed_by UUID,
    submission_id UUID,
    claimed_at TIMESTAMPTZ,
    linked_by UUID,
    linked_at TIMESTAMPTZ,
    FOREIGN KEY (draft_id, workspace_id, year)
        REFERENCES public.conference_publication(draft_id, workspace_id, year) ON DELETE CASCADE,
    FOREIGN KEY (submission_id, draft_id, track, claimed_by)
        REFERENCES public.native_submission(id, draft_id, track, author_id) ON DELETE CASCADE,
    CHECK ((claimed_by IS NULL) = (submission_id IS NULL) AND (claimed_by IS NULL) = (claimed_at IS NULL)),
    CHECK (status NOT IN ('claimed', 'linked') OR claimed_by IS NOT NULL),
    CHECK (status NOT IN ('nominated', 'expired') OR claimed_by IS NULL),
    CHECK ((status = 'linked') = (linked_by IS NOT NULL) AND (linked_by IS NULL) = (linked_at IS NULL))
);
CREATE UNIQUE INDEX uq_native_import_active_paper ON public.native_import_continuation (workspace_id, paper_id)
    WHERE status IN ('nominated', 'claimed', 'linked');
CREATE UNIQUE INDEX uq_native_import_active_submission ON public.native_import_continuation (submission_id)
    WHERE status IN ('claimed', 'linked');
CREATE INDEX idx_native_import_draft ON public.native_import_continuation (draft_id, created_at);
CREATE INDEX idx_native_import_nomination ON public.native_import_continuation (nominated_email) WHERE status = 'nominated';
CREATE INDEX idx_native_import_claimant ON public.native_import_continuation (claimed_by) WHERE claimed_by IS NOT NULL;

ALTER TABLE public.native_import_continuation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.native_import_continuation FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.native_import_continuation FROM PUBLIC, confqual_app;

DO $$
DECLARE api_role TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON public.native_import_continuation FROM %I', api_role);
        END IF;
    END LOOP;
END
$$;

COMMIT;
