-- Stop the application first. This fails and changes nothing while a note has no edition or
-- author participant. Give those notes values, or delete them, before you run it again.
BEGIN;

ALTER TABLE public.note ALTER COLUMN author_participant_id SET NOT NULL;
ALTER TABLE public.note ALTER COLUMN edition_id SET NOT NULL;

COMMIT;
