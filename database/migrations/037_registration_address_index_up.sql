BEGIN;

-- Conflict checks look up every address an account registered with, for each paper they
-- test. The existing index leaves out cancelled registrations.
CREATE INDEX idx_native_registration_account
    ON public.native_registration (account_id, draft_id);

COMMIT;
