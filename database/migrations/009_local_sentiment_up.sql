BEGIN;

ALTER TABLE review ADD COLUMN sentiment_method TEXT
    CHECK (sentiment_method IN ('minilm', 'rules', 'rules_fallback'));
ALTER TABLE review ADD COLUMN sentiment_version TEXT;
ALTER TABLE review ADD CONSTRAINT review_sentiment_provenance
    CHECK ((sentiment_method IS NULL) = (sentiment_version IS NULL));

CREATE TABLE edition_sentiment (
    workspace_id UUID NOT NULL DEFAULT confqual_current_workspace_id(),
    edition_id INTEGER NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'running', 'done', 'fallback', 'error')),
    run_id UUID,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    reviewed INTEGER NOT NULL DEFAULT 0 CHECK (reviewed >= 0),
    abstained INTEGER NOT NULL DEFAULT 0 CHECK (abstained >= 0),
    CHECK ((status = 'running') = (run_id IS NOT NULL)),
    PRIMARY KEY (workspace_id, edition_id),
    FOREIGN KEY (workspace_id, edition_id) REFERENCES edition(workspace_id, id) ON DELETE CASCADE
);

ALTER TABLE edition_sentiment ENABLE ROW LEVEL SECURITY;
ALTER TABLE edition_sentiment FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON edition_sentiment FOR ALL TO confqual_app
    USING (workspace_id = confqual_current_workspace_id())
    WITH CHECK (workspace_id = confqual_current_workspace_id());
REVOKE ALL ON edition_sentiment FROM PUBLIC;
DO $$
DECLARE api_role TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON edition_sentiment FROM %I', api_role);
        END IF;
    END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON edition_sentiment TO confqual_app;

COMMIT;
