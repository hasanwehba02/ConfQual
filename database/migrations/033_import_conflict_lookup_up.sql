BEGIN;

-- The title without case, spaces and punctuation, to find a native paper that a nominated
-- import may turn out to be. Both have to match titleKey in backend/services/nativeAccess.js.
-- Hash, because an imported title has no length limit and a B-tree refuses very long keys.
CREATE INDEX idx_native_import_nominated_title ON public.native_import_continuation USING hash
    (regexp_replace(lower(title), '[[:space:][:punct:]]+', '', 'g')) WHERE status = 'nominated';
CREATE INDEX idx_native_submission_title ON public.native_submission_revision
    (regexp_replace(lower(title), '[[:space:][:punct:]]+', '', 'g'));
CREATE INDEX idx_native_import_paper ON public.native_import_continuation (workspace_id, paper_id);

COMMIT;
