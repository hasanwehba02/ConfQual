BEGIN;

-- A conference-wide note outlives the edition it was written in, and a note may have no known
-- author participant. Before, one was guessed, and deleting that participant deleted the note.
ALTER TABLE public.note ALTER COLUMN edition_id DROP NOT NULL;
ALTER TABLE public.note ALTER COLUMN author_participant_id DROP NOT NULL;

COMMIT;
