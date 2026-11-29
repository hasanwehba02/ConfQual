BEGIN;

CREATE TABLE import_run (
    id BIGSERIAL PRIMARY KEY,
    workspace_id UUID NOT NULL DEFAULT confqual_current_workspace_id() REFERENCES workspace(id) ON DELETE CASCADE,
    target_key TEXT NOT NULL CHECK (char_length(target_key) = 64),
    source_sha256 TEXT NOT NULL CHECK (char_length(source_sha256) = 64),
    source_name TEXT NOT NULL CHECK (char_length(source_name) BETWEEN 1 AND 255),
    source_format TEXT NOT NULL DEFAULT 'easychair-xlsx' CHECK (source_format = 'easychair-xlsx'),
    actor_user_id TEXT,
    requested_metadata JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(requested_metadata) = 'object'),
    mapping_signature TEXT,
    worker_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'cancel_requested', 'done', 'error', 'cancelled', 'interrupted')),
    stage TEXT NOT NULL,
    edition_id INTEGER,
    reconciliation JSONB,
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (workspace_id, target_key, source_sha256)
);

CREATE INDEX import_run_workspace_created_idx ON import_run (workspace_id, created_at DESC);
CREATE UNIQUE INDEX import_run_completed_target_idx ON import_run (workspace_id, target_key)
    WHERE status = 'done';

ALTER TABLE import_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_run FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON import_run FOR ALL TO confqual_app
    USING (workspace_id = confqual_current_workspace_id())
    WITH CHECK (workspace_id = confqual_current_workspace_id());
REVOKE ALL ON import_run FROM PUBLIC;
DO $$
DECLARE api_role TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON import_run FROM %I', api_role);
        END IF;
    END LOOP;
END
$$;
GRANT SELECT, INSERT, UPDATE, DELETE ON import_run TO confqual_app;
GRANT USAGE, SELECT ON SEQUENCE import_run_id_seq TO confqual_app;

COMMIT;
