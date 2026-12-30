BEGIN;

-- Accepting an invitation compares when it was sent with later removals and
-- revocations. Invitations that predate this column count as the oldest, so any
-- recorded removal cancels them. Setting the default separately avoids an UPDATE,
-- which forced row-level security would silently limit.
ALTER TABLE public.conference_invitation ADD COLUMN created_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity';
ALTER TABLE public.conference_invitation ALTER COLUMN created_at SET DEFAULT clock_timestamp();

ALTER TABLE public.native_author_invitation ADD COLUMN created_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity';
ALTER TABLE public.native_author_invitation ALTER COLUMN created_at SET DEFAULT clock_timestamp();

ALTER TABLE public.native_chair_invitation ADD COLUMN created_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity';
ALTER TABLE public.native_chair_invitation ALTER COLUMN created_at SET DEFAULT clock_timestamp();

ALTER TABLE public.native_reviewer_invitation ADD COLUMN created_at TIMESTAMPTZ NOT NULL DEFAULT '-infinity';
ALTER TABLE public.native_reviewer_invitation ALTER COLUMN created_at SET DEFAULT clock_timestamp();

COMMIT;
