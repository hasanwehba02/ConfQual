BEGIN;

ALTER TABLE edition ADD CONSTRAINT uq_edition_workspace_id UNIQUE (workspace_id, id);

CREATE TABLE submission_custom_field (
    workspace_id UUID NOT NULL DEFAULT confqual_current_workspace_id(),
    edition_id INTEGER NOT NULL,
    name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
    type TEXT NOT NULL CHECK (type IN ('text', 'number', 'boolean')),
    visibility TEXT NOT NULL CHECK (visibility IN ('chairs', 'workspace')),
    paper_values JSONB NOT NULL CHECK (jsonb_typeof(paper_values) = 'object'),
    FOREIGN KEY (workspace_id, edition_id) REFERENCES edition(workspace_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX uq_custom_field_edition_name
    ON submission_custom_field (workspace_id, edition_id, lower(name));

ALTER TABLE submission_custom_field ENABLE ROW LEVEL SECURITY;
ALTER TABLE submission_custom_field FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON submission_custom_field FOR ALL TO confqual_app
    USING (workspace_id = confqual_current_workspace_id())
    WITH CHECK (workspace_id = confqual_current_workspace_id());
REVOKE ALL ON submission_custom_field FROM PUBLIC;
DO $$
DECLARE
    api_role TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON submission_custom_field FROM %I', api_role);
        END IF;
    END LOOP;
END
$$;
GRANT SELECT, INSERT, UPDATE ON submission_custom_field TO confqual_app;

COMMIT;
