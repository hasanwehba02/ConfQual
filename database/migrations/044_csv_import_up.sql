BEGIN;

-- Import runs also record uploads of CSV files.
ALTER TABLE public.import_run
    DROP CONSTRAINT import_run_source_format_check,
    ADD CONSTRAINT import_run_source_format_check CHECK (source_format IN ('easychair-xlsx', 'csv'));

COMMIT;
