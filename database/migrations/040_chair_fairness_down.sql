-- Stop the application first. This deletes the recorded addresses of chairs, so a conflict known
-- only by an earlier address is no longer found, and the dates of every discussion stage. Neither
-- can be recovered without a backup.
BEGIN;

ALTER TABLE public.native_stage_window DISABLE TRIGGER refuse_archived_write;
DELETE FROM public.native_stage_window WHERE stage = 'discussion';
ALTER TABLE public.native_stage_window ENABLE TRIGGER refuse_archived_write;
ALTER TABLE public.native_stage_window DROP CONSTRAINT native_stage_window_stage_check;
ALTER TABLE public.native_stage_window ADD CONSTRAINT native_stage_window_stage_check
    CHECK (stage IN ('rebuttal', 'meta_review'));
ALTER TABLE public.native_deadline_extension DROP COLUMN despite_conflict;
DROP TABLE public.native_chair_address;

COMMIT;
