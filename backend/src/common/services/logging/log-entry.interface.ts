/** Canonical, security-filtered logging event shared by both transports. */
export type AppLogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'verbose' | 'trace';
export type LogSource = 'http' | 'websocket' | 'engine' | 'browser' | 'automation' |
  'mcp' | 'webhook' | 'job' | 'infra' | 'framework' | 'application';
export type LogActorType = 'user' | 'api_key' | 'automation' | 'system' | 'remote' | 'unknown';

export interface StructuredLogError {
  name: string;
  code?: string;
  message?: string;
  stack?: string;
  category?: string;
  retryable?: boolean;
  cause?: StructuredLogError;
  truncated?: boolean;
}

/** V1 records remain readable; V2 producers use ApplicationLogEntryV2. */
export interface ApplicationLogEntry {
  schemaVersion?: 2;
  sequenceNumber?: number;
  processId?: number;
  component?: string;
  operationId?: string;
  parentOperationId?: string;
  browserInstanceId?: string;
  browserProviderId?: string;
  browserVersion?: string;
  browserPid?: number;
  engineType?: string;
  proxyId?: string;
  jobId?: string;
  installationId?: string;
  trace?: string;
  eventId: string;
  timestamp: string;
  level: AppLogLevel;
  context: string;
  operation?: string;
  eventType?: string;
  message: string;
  source: LogSource;
  requestId?: string;
  correlationId?: string;
  incidentId?: string;
  sessionId?: string;
  connectionAttemptId?: string;
  engineGenerationId?: string;
  instanceId: string;
  bootId: string;
  elapsedMs?: number;
  status?: 'started' | 'succeeded' | 'failed' | 'skipped';
  reasonCode?: string;
  actorType?: LogActorType;
  actorId?: string;
  error?: StructuredLogError;
  metadata?: Record<string, unknown>;
}

export interface ApplicationLogEntryV2 extends ApplicationLogEntry {
  schemaVersion: 2;
  sequenceNumber: number;
  processId: number;
  component: string;
  eventType: string;
}

export const LOG_LEVEL_ORDER: AppLogLevel[] = ['fatal', 'error', 'warn', 'info', 'debug', 'verbose', 'trace'];

export function isLevelEnabled(level: AppLogLevel, threshold: AppLogLevel): boolean {
  const rank = LOG_LEVEL_ORDER.indexOf(level);
  const limit = LOG_LEVEL_ORDER.indexOf(threshold);
  return rank >= 0 && limit >= 0 && rank <= limit;
}
