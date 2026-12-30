BEGIN;

-- Every verified address a chair has used in a conference, the lead chair included. Conflict
-- checks compare all of them, so changing the account email cannot hide a conflict. Addresses
-- used before this migration are not known: the application records from the next chair request.
CREATE TABLE public.native_chair_address (
    draft_id UUID NOT NULL REFERENCES public.conference_publication(draft_id) ON DELETE CASCADE,
    account_id UUID NOT NULL,
    email TEXT NOT NULL CHECK (char_length(email) > 0),
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (draft_id, account_id, email)
);

-- True when the lead chair moved the deadline despite a conflict on the track, because no other
-- chair could.
ALTER TABLE public.native_deadline_extension ADD COLUMN despite_conflict BOOLEAN NOT NULL DEFAULT false;

-- Reviewers read the discussion, and may change a submitted review, only once this stage opens.
ALTER TABLE public.native_stage_window DROP CONSTRAINT native_stage_window_stage_check;
ALTER TABLE public.native_stage_window ADD CONSTRAINT native_stage_window_stage_check
    CHECK (stage IN ('rebuttal', 'meta_review', 'discussion'));

ALTER TABLE public.native_chair_address ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.native_chair_address FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.native_chair_address FROM PUBLIC, confqual_app;
DO $$
DECLARE api_role TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON public.native_chair_address FROM %I', api_role);
        END IF;
    END LOOP;
END
$$;
CREATE TRIGGER refuse_archived_write BEFORE INSERT OR UPDATE OR DELETE ON public.native_chair_address
    FOR EACH ROW EXECUTE FUNCTION public.refuse_archived_write('draft_id');

COMMIT;
