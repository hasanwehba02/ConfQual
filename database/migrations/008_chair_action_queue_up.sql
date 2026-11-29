BEGIN;

CREATE TABLE alert_rule_change (
    id BIGSERIAL PRIMARY KEY,
    workspace_id UUID NOT NULL DEFAULT confqual_current_workspace_id()
        REFERENCES workspace(id) ON DELETE CASCADE,
    edition_id INTEGER NOT NULL,
    rule_key TEXT NOT NULL,
    old_threshold_value NUMERIC,
    new_threshold_value NUMERIC NOT NULL,
    old_is_enabled BOOLEAN,
    new_is_enabled BOOLEAN NOT NULL,
    actor_user_id UUID,
    changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (workspace_id, edition_id)
        REFERENCES edition(workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_alert_rule_change_edition
    ON alert_rule_change (workspace_id, edition_id, changed_at DESC);

CREATE TABLE alert_occurrence (
    id BIGSERIAL PRIMARY KEY,
    workspace_id UUID NOT NULL DEFAULT confqual_current_workspace_id()
        REFERENCES workspace(id) ON DELETE CASCADE,
    edition_id INTEGER NOT NULL,
    fingerprint CHAR(64) NOT NULL,
    severity TEXT NOT NULL,
    category TEXT NOT NULL,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    action_label TEXT NOT NULL,
    affected_ids JSONB NOT NULL DEFAULT '[]'::JSONB
        CHECK (jsonb_typeof(affected_ids) = 'array'),
    target TEXT,
    filter_key TEXT,
    status TEXT NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'assigned', 'resolved')),
    assignee_user_id UUID,
    is_current BOOLEAN NOT NULL DEFAULT true,
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at TIMESTAMPTZ,
    UNIQUE (workspace_id, id),
    FOREIGN KEY (workspace_id, edition_id)
        REFERENCES edition(workspace_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX uq_alert_occurrence_current_fingerprint
    ON alert_occurrence (workspace_id, edition_id, fingerprint)
    WHERE is_current;
CREATE INDEX idx_alert_occurrence_edition_status
    ON alert_occurrence (workspace_id, edition_id, is_current, status, last_seen_at DESC);

CREATE TABLE alert_occurrence_event (
    id BIGSERIAL PRIMARY KEY,
    workspace_id UUID NOT NULL DEFAULT confqual_current_workspace_id()
        REFERENCES workspace(id) ON DELETE CASCADE,
    occurrence_id BIGINT NOT NULL,
    event_type TEXT NOT NULL
        CHECK (event_type IN ('detected', 'assigned', 'resolved', 'reopened', 'cleared')),
    actor_user_id UUID,
    details JSONB NOT NULL DEFAULT '{}'::JSONB
        CHECK (jsonb_typeof(details) = 'object'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (workspace_id, occurrence_id)
        REFERENCES alert_occurrence(workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_alert_occurrence_event_history
    ON alert_occurrence_event (workspace_id, occurrence_id, created_at, id);

-- Queue assignment needs the active workspace's chair/admin roster. Keep the
-- membership table owner-visible for authentication, but scope API-role reads.
ALTER TABLE workspace_member ENABLE ROW LEVEL SECURITY;
CREATE POLICY action_queue_membership_read ON workspace_member
    FOR SELECT TO confqual_app
    USING (workspace_id = confqual_current_workspace_id());
REVOKE ALL ON workspace_member FROM PUBLIC;
GRANT SELECT ON workspace_member TO confqual_app;

DO $$
DECLARE
    table_name TEXT;
BEGIN
    FOREACH table_name IN ARRAY ARRAY[
        'alert_rule_change', 'alert_occurrence', 'alert_occurrence_event'
    ] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
        EXECUTE format(
            'CREATE POLICY workspace_isolation ON %I FOR ALL TO confqual_app USING (workspace_id = confqual_current_workspace_id()) WITH CHECK (workspace_id = confqual_current_workspace_id())',
            table_name
        );
        EXECUTE format('REVOKE ALL ON %I FROM PUBLIC', table_name);
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO confqual_app', table_name);
    END LOOP;
END
$$;

DO $$
DECLARE
    api_role TEXT;
    table_name TEXT;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL ON workspace_member FROM %I', api_role);
            FOREACH table_name IN ARRAY ARRAY[
                'alert_rule_change', 'alert_occurrence', 'alert_occurrence_event'
            ] LOOP
                EXECUTE format('REVOKE ALL ON %I FROM %I', table_name, api_role);
            END LOOP;
        END IF;
    END LOOP;
END
$$;

GRANT USAGE, SELECT ON SEQUENCE alert_rule_change_id_seq TO confqual_app;
GRANT USAGE, SELECT ON SEQUENCE alert_occurrence_id_seq TO confqual_app;
GRANT USAGE, SELECT ON SEQUENCE alert_occurrence_event_id_seq TO confqual_app;

COMMIT;
