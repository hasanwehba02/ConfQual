BEGIN;

-- The workspace that holds one person's made-up sample conference. It has no members, so it is
-- never chosen or listed as a real workspace: only the sample middleware finds it.
ALTER TABLE public.workspace ADD COLUMN sample_for UUID UNIQUE;

COMMIT;
