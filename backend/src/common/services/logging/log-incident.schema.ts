/** Additive projection tables. Raw event JSON and ingestion checkpoints are never rewritten. */
export const INCIDENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS log_incident_projection (id INTEGER PRIMARY KEY CHECK(id=1), cursor INTEGER NOT NULL DEFAULT 0, lost_rows INTEGER NOT NULL DEFAULT 0);
INSERT OR IGNORE INTO log_incident_projection(id) VALUES(1);
CREATE TABLE IF NOT EXISTS log_incident_scopes (scope TEXT PRIMARY KEY, last_ts INTEGER NOT NULL, evidence_count INTEGER NOT NULL, overflow INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS incident_scope_time ON log_incident_scopes(last_ts);
CREATE TABLE IF NOT EXISTS log_incident_evidence (scope TEXT NOT NULL, event_id TEXT NOT NULL, ts INTEGER NOT NULL, boot_id TEXT NOT NULL, seq INTEGER NOT NULL, evidence TEXT NOT NULL, PRIMARY KEY(scope,event_id));
CREATE INDEX IF NOT EXISTS incident_evidence_order ON log_incident_evidence(scope,ts,boot_id,seq,event_id);
CREATE TABLE IF NOT EXISTS log_incidents (incident_id TEXT PRIMARY KEY, scope TEXT NOT NULL, opened_ts INTEGER NOT NULL, last_ts INTEGER NOT NULL, status TEXT NOT NULL, category TEXT NOT NULL, session_id TEXT, summary TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS incident_list_order ON log_incidents(opened_ts DESC,incident_id DESC);
CREATE INDEX IF NOT EXISTS incident_scope ON log_incidents(scope);
CREATE INDEX IF NOT EXISTS incident_session ON log_incidents(session_id,opened_ts);
CREATE INDEX IF NOT EXISTS incident_status ON log_incidents(status,opened_ts);
CREATE TABLE IF NOT EXISTS log_incident_links (scope TEXT NOT NULL, incident_id TEXT NOT NULL, event_id TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY(incident_id,event_id));
CREATE INDEX IF NOT EXISTS incident_link_event ON log_incident_links(event_id);
CREATE INDEX IF NOT EXISTS incident_link_scope ON log_incident_links(scope);
`;
