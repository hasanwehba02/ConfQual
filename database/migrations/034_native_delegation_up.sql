BEGIN;

ALTER TABLE public.trusted_activation_proof DROP CONSTRAINT trusted_activation_proof_scope_kind_check;
ALTER TABLE public.trusted_activation_proof ADD CONSTRAINT trusted_activation_proof_scope_kind_check
    CHECK (scope_kind IN (
        'conference_invitation',
        'native_chair_invitation',
        'native_reviewer_invitation',
        'native_review_delegation',
        'workspace_provision',
        'support_grant'
    ));

-- No row means delegation is off for the track. Removing the row stops all use at once.
CREATE TABLE public.native_delegation_policy (
    draft_id UUID NOT NULL REFERENCES public.conference_publication(draft_id) ON DELETE CASCADE,
    track TEXT NOT NULL CHECK (track IN ('research', 'demos')),
    per_reviewer INTEGER NOT NULL CHECK (per_reviewer BETWEEN 1 AND 20),
    per_paper INTEGER NOT NULL CHECK (per_paper BETWEEN 1 AND 20),
    set_by UUID NOT NULL,
    set_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (draft_id, track)
);

-- One request by an assigned reviewer for help from one person on one paper.
-- proposed -> pending (a chair approved it) -> accepted. Every other status is final.
-- The contribution is never a review. The draft is private to the subreviewer.
CREATE TABLE public.native_review_delegation (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    draft_id UUID NOT NULL REFERENCES public.conference_publication(draft_id) ON DELETE CASCADE,
    assignment_id UUID NOT NULL REFERENCES public.native_review_assignment(id) ON DELETE CASCADE,
    email TEXT NOT NULL CHECK (email = lower(btrim(email)) AND char_length(email) BETWEEN 3 AND 254),
    status TEXT NOT NULL DEFAULT 'proposed'
        CHECK (status IN ('proposed', 'refused', 'pending', 'accepted', 'declined', 'withdrawn', 'expired')),
    proposed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    approved_by UUID,
    approved_at TIMESTAMPTZ,
    -- While pending, when the invitation ends. Once accepted, when the access ends.
    expires_at TIMESTAMPTZ,
    accepted_by UUID,
    accepted_at TIMESTAMPTZ,
    ended_by UUID,
    ended_at TIMESTAMPTZ,
    draft TEXT CHECK (char_length(draft) <= 20000),
    draft_version INTEGER NOT NULL DEFAULT 0 CHECK (draft_version >= 0),
    contribution TEXT CHECK (char_length(contribution) BETWEEN 1 AND 20000),
    contribution_paper_version INTEGER,
    contributed_at TIMESTAMPTZ,
    CHECK ((approved_by IS NULL) = (approved_at IS NULL) AND (approved_by IS NULL) = (expires_at IS NULL)),
    CHECK ((accepted_by IS NULL) = (accepted_at IS NULL)),
    CHECK (status NOT IN ('pending', 'accepted') OR approved_by IS NOT NULL),
    CHECK (status <> 'accepted' OR accepted_by IS NOT NULL),
    CHECK ((contribution IS NULL) = (contributed_at IS NULL)
        AND (contribution IS NULL) = (contribution_paper_version IS NULL))
);
CREATE UNIQUE INDEX uq_native_review_delegation_open
    ON public.native_review_delegation (assignment_id, email) WHERE status IN ('proposed', 'pending', 'accepted');
CREATE INDEX idx_native_review_delegation_draft ON public.native_review_delegation (draft_id);
CREATE INDEX idx_native_review_delegation_email ON public.native_review_delegation (email);
CREATE INDEX idx_native_review_delegation_account ON public.native_review_delegation (accepted_by);

DO $$
DECLARE table_name TEXT;
DECLARE api_role TEXT;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['native_delegation_policy', 'native_review_delegation'] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
        EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', table_name);
        EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, confqual_app', table_name);
        FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
            IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
                EXECUTE format('REVOKE ALL ON public.%I FROM %I', table_name, api_role);
            END IF;
        END LOOP;
        EXECUTE format('CREATE TRIGGER refuse_archived_write BEFORE INSERT OR UPDATE OR DELETE ON public.%I
            FOR EACH ROW EXECUTE FUNCTION public.refuse_archived_write(%L)', table_name, 'draft_id');
    END LOOP;
END
$$;

COMMIT;
