BEGIN;

CREATE TABLE saved_import_mapping (
    workspace_id UUID NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
    name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
    workbook_signature TEXT NOT NULL,
    mapping JSONB NOT NULL,
    PRIMARY KEY (workspace_id, name)
);

ALTER TABLE saved_import_mapping ENABLE ROW LEVEL SECURITY;
ALTER TABLE saved_import_mapping FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON saved_import_mapping FOR ALL TO confqual_app
    USING (workspace_id = confqual_current_workspace_id())
    WITH CHECK (workspace_id = confqual_current_workspace_id());
GRANT SELECT, INSERT ON saved_import_mapping TO confqual_app;

COMMIT;
