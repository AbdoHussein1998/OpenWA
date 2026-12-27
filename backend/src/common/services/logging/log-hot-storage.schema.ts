export const HOT_SCHEMA = `
CREATE TABLE IF NOT EXISTS log_events (
  row_id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  ts INTEGER NOT NULL,
  boot_id TEXT NOT NULL,
  sequence_no INTEGER NOT NULL,
  level TEXT NOT NULL,
  component TEXT,
  event_type TEXT,
  session_id TEXT,
  incident_id TEXT,
  correlation_id TEXT,
  request_id TEXT,
  operation_id TEXT,
  engine_generation_id TEXT,
  connection_attempt_id TEXT,
  browser_instance_id TEXT,
  provider_id TEXT,
  proxy_id TEXT,
  job_id TEXT,
  installation_id TEXT,
  error_code TEXT,
  status TEXT,
  record TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS hot_time ON log_events(ts, boot_id, sequence_no, event_id);
CREATE INDEX IF NOT EXISTS hot_session ON log_events(session_id, ts);
CREATE INDEX IF NOT EXISTS hot_incident ON log_events(incident_id, ts);
CREATE INDEX IF NOT EXISTS hot_correlation ON log_events(correlation_id, ts);
CREATE INDEX IF NOT EXISTS hot_request ON log_events(request_id, ts);
CREATE INDEX IF NOT EXISTS hot_level ON log_events(level, ts);
CREATE INDEX IF NOT EXISTS hot_component ON log_events(component, ts);
CREATE TABLE IF NOT EXISTS log_ingestion_checkpoints (
  source_key TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  byte_offset INTEGER NOT NULL DEFAULT 0,
  discarding INTEGER NOT NULL DEFAULT 0,
  invalid_count INTEGER NOT NULL DEFAULT 0,
  identity TEXT NOT NULL DEFAULT '',
  complete INTEGER NOT NULL DEFAULT 0
);
`;
export const HOT_FILTER_COLUMNS = {
  level: 'level', component: 'component', eventType: 'event_type', sessionId: 'session_id',
  incidentId: 'incident_id', correlationId: 'correlation_id', requestId: 'request_id',
  operationId: 'operation_id', engineGenerationId: 'engine_generation_id',
  connectionAttemptId: 'connection_attempt_id', browserInstanceId: 'browser_instance_id',
  browserProviderId: 'provider_id', proxyId: 'proxy_id', jobId: 'job_id', installationId: 'installation_id',
  errorCode: 'error_code', status: 'status', bootId: 'boot_id',
} as const;

/** Column mapping for the unified TypeORM `data` database entities (camelCase, matching Session/Message). */
export const DB_FILTER_COLUMNS = {
  level: 'level', component: 'component', eventType: 'eventType', sessionId: 'sessionId',
  incidentId: 'incidentId', correlationId: 'correlationId', requestId: 'requestId',
  operationId: 'operationId', engineGenerationId: 'engineGenerationId',
  connectionAttemptId: 'connectionAttemptId', browserInstanceId: 'browserInstanceId',
  browserProviderId: 'providerId', proxyId: 'proxyId', jobId: 'jobId', installationId: 'installationId',
  errorCode: 'errorCode', status: 'status', bootId: 'bootId',
} as const;
