BEGIN;

-- People set up their own authenticator. 'own_enrollment' is started by the signed-in person, once.
ALTER TABLE public.trusted_activation_proof DROP CONSTRAINT trusted_activation_proof_scope_kind_check;
ALTER TABLE public.trusted_activation_proof ADD CONSTRAINT trusted_activation_proof_scope_kind_check
    CHECK (scope_kind IN (
        'conference_invitation',
        'native_chair_invitation',
        'native_reviewer_invitation',
        'native_review_delegation',
        'workspace_provision',
        'support_grant',
        'own_enrollment'
    ));

-- Who opened the submission link of a conference. Without it an account sees no conference.
CREATE TABLE public.native_conference_author (
    draft_id UUID NOT NULL REFERENCES public.conference_publication(draft_id) ON DELETE CASCADE,
    account_id UUID NOT NULL,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (draft_id, account_id)
);
CREATE INDEX idx_native_conference_author_account ON public.native_conference_author (account_id);
CREATE TRIGGER refuse_archived_write BEFORE INSERT OR UPDATE OR DELETE ON public.native_conference_author
    FOR EACH ROW EXECUTE FUNCTION public.refuse_archived_write('draft_id');

-- Someone who wants to run conferences asks, and an operator decides.
CREATE TABLE public.access_request (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL,
    email TEXT NOT NULL CHECK (email = lower(email) AND char_length(email) BETWEEN 3 AND 254),
    name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
    organisation TEXT NOT NULL CHECK (char_length(organisation) BETWEEN 1 AND 160),
    message TEXT NOT NULL DEFAULT '' CHECK (char_length(message) <= 1000),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    decided_by UUID,
    decided_at TIMESTAMPTZ,
    CHECK ((status = 'pending') = (decided_at IS NULL) AND (decided_at IS NULL) = (decided_by IS NULL))
);
CREATE UNIQUE INDEX uq_access_request_pending ON public.access_request (user_id) WHERE status = 'pending';
CREATE INDEX idx_access_request_user ON public.access_request (user_id, created_at DESC);

DO $$
DECLARE api_role TEXT;
DECLARE table_name TEXT;
BEGIN
    FOREACH table_name IN ARRAY ARRAY['native_conference_author', 'access_request'] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
        EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', table_name);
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
