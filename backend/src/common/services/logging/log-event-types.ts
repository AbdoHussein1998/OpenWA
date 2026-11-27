import type { ApplicationLogEntry } from './log-entry.interface';

/** Every canonical field, including absent optional fields, is reserved. */
export const CANONICAL_LOG_KEYS: ReadonlySet<string> = new Set<keyof ApplicationLogEntry>([
  'schemaVersion', 'sequenceNumber', 'processId', 'component', 'eventId', 'timestamp',
  'level', 'context', 'message', 'source', 'eventType', 'operation', 'operationId',
  'parentOperationId', 'status', 'reasonCode', 'elapsedMs', 'requestId', 'correlationId',
  'incidentId', 'sessionId', 'connectionAttemptId', 'engineGenerationId', 'engineType',
  'browserInstanceId', 'browserProviderId', 'browserVersion', 'browserPid', 'proxyId',
  'jobId', 'installationId', 'instanceId', 'bootId', 'actorType', 'actorId', 'error',
  'trace', 'metadata',
]);

export const LEGACY_LOG_EVENT_TYPE = 'application.log';
export const LOG_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,159}$/;
export const LOG_EVENT_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,159}$/;
