import { AppLogLevel, LOG_LEVEL_ORDER } from './log-entry.interface';

/** Runtime settings; only console level and retention can be changed from Infrastructure. */
let retentionDays = Number(process.env.LOG_RETENTION_DAYS ?? 30);
if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 365) retentionDays = 30;
export function getRetentionDays(): number { return retentionDays; }
export function setRetentionDays(days: number): void {
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error('invalid_log_retention_days');
  retentionDays = days;
}


/** Environment-only in Phase 2. Keep legacy TRACE capture unless explicitly changed.
 * INFO is the minimum capture threshold so lifecycle and failure evidence is retained. */
export function getStorageLevel(env: NodeJS.ProcessEnv = process.env): AppLogLevel {
  const value = env.LOG_STORAGE_LEVEL?.trim().toLowerCase() as AppLogLevel;
  return LOG_LEVEL_ORDER.indexOf(value) >= LOG_LEVEL_ORDER.indexOf('info') ? value : 'trace';
}

function boundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw || !/^\d+$/.test(raw.trim())) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}

export function getStackMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  return boundedInt(env.LOG_STACK_MAX_BYTES, 16384, 1024, 16384);
}

export function getErrorCauseMaxDepth(env: NodeJS.ProcessEnv = process.env): number {
  return boundedInt(env.LOG_ERROR_CAUSE_MAX_DEPTH, 5, 0, 8);
}

export function getMetadataMaxDepth(env: NodeJS.ProcessEnv = process.env): number {
  return boundedInt(env.LOG_METADATA_MAX_DEPTH, 5, 1, 6);
}

/** Writer configuration is environment-only and bounded. Read once per writer. */
export function getWriterSettings(env: NodeJS.ProcessEnv = process.env) {
  const maxQueueBytes = boundedInt(env.LOG_MAX_QUEUE_SIZE_MB, 32, 1, 256) * 1024 * 1024;
  const reserveBytes = Math.min(maxQueueBytes / 2,
    boundedInt(env.LOG_CRITICAL_QUEUE_RESERVE_MB, 4, 1, 128) * 1024 * 1024);
  return {
    maxQueueBytes, reserveBytes,
    rotationMs: boundedInt(env.LOG_ROTATION_INTERVAL_MINUTES, 60, 1, 1440) * 60_000,
    maxSegmentBytes: boundedInt(env.LOG_SEGMENT_MAX_SIZE_MB, 64, 1, 1024) * 1024 * 1024,
    syncIntervalMs: boundedInt(env.LOG_FLUSH_INTERVAL_MS, 1000, 100, 60_000),
    shutdownTimeoutMs: boundedInt(env.LOG_SHUTDOWN_FLUSH_TIMEOUT_MS, 5000, 100, 60_000),
    retryMs: boundedInt(env.LOG_WRITE_RETRY_INTERVAL_MS, 1000, 100, 60_000),
    crashPersistence: env.LOG_CRASH_PERSISTENCE_ENABLED?.trim().toLowerCase() !== 'false',
  };
}
export type LogWriterSettings = ReturnType<typeof getWriterSettings>;

/** Dedicated hot index settings. Source spool remains authoritative. */
export function getHotLogSettings(env: NodeJS.ProcessEnv = process.env) {
  return {
    enabled: env.LOG_HOT_STORAGE_ENABLED?.trim().toLowerCase() !== 'false',
    retentionHours: boundedInt(env.LOG_HOT_RETENTION_HOURS, 24, 24, 168),
    intervalMs: boundedInt(env.LOG_INDEX_INTERVAL_MS, 1000, 250, 60_000),
    batchSize: boundedInt(env.LOG_INDEX_BATCH_SIZE, 500, 1, 1000),
    busyTimeoutMs: boundedInt(env.LOG_SQLITE_BUSY_TIMEOUT_MS, 5000, 100, 30_000),
    queryTimeoutMs: boundedInt(env.LOG_QUERY_TIMEOUT_MS, 5000, 500, 60_000),
  };
}
export type HotLogSettings = ReturnType<typeof getHotLogSettings>;
/** Keep source files for the entire searchable period, even if indexing is offline.
 * UTC-day granularity intentionally retains up to one extra day. */
export function hotSourceCutoffDay(now = Date.now()): string {
  return new Date(now - getHotLogSettings().retentionHours * 3_600_000 - 300_000).toISOString().slice(0, 10);
}

/** Soft per-spool admission budgets; no deletion of unverified evidence by default. */
export function getArchiveSettings(env: NodeJS.ProcessEnv = process.env) {
  return {
    spoolMaxBytes: boundedInt(env.LOG_SPOOL_MAX_SIZE_MB, 2048, 1, 1_048_576) * 1048576,
    minFreeBytes: boundedInt(env.LOG_DISK_MIN_FREE_MB, 1024, 0, 1_048_576) * 1048576,
    diskReserveBytes: boundedInt(env.LOG_DISK_CRITICAL_RESERVE_MB, 64, 0, 1024) * 1048576,
    pressureSampleMs: boundedInt(env.LOG_DISK_SAMPLE_INTERVAL_MS, 1000, 100, 60000),
    maintenanceMs: boundedInt(env.LOG_ARCHIVE_MAINTENANCE_MS, 300000, 1000, 3600000),
    maintenanceLimit: boundedInt(env.LOG_ARCHIVE_BATCH_LIMIT, 32, 1, 256),
    quarantineMaxBytes: boundedInt(env.LOG_QUARANTINE_MAX_SIZE_MB, 512, 1, 1_048_576) * 1048576,
    quarantineRetentionDays: boundedInt(env.LOG_QUARANTINE_RETENTION_DAYS, 30, 1, 365),
    discardRecoveredQuarantine: env.LOG_QUARANTINE_DELETE_VERIFIED?.trim().toLowerCase() === 'true',
    hotMaxBytes: boundedInt(env.LOG_HOT_MAX_SIZE_MB, 8192, 1, 1_048_576) * 1048576,
    archiveMaxBytes: boundedInt(env.LOG_ARCHIVE_MAX_SIZE_MB, 10240, 1, 1_048_576) * 1048576,
  };
}
export type LogArchiveSettings = ReturnType<typeof getArchiveSettings>;

export function getResourceLogSettings(env: NodeJS.ProcessEnv = process.env) {
  return { enabled: env.LOG_RESOURCE_MONITOR_ENABLED?.trim().toLowerCase() !== 'false',
    intervalMs: boundedInt(env.LOG_RESOURCE_SAMPLE_INTERVAL_SECONDS, 30, 5, 3600) * 1000,
    eventLoopWarnMs: boundedInt(env.LOG_EVENT_LOOP_WARN_MS, 200, 20, 60000) };
}

export function getIncidentLogSettings(env:NodeJS.ProcessEnv=process.env) {
  return {enabled:env.LOG_INCIDENT_TRACKING_ENABLED?.trim().toLowerCase()!=='false',retentionDays:boundedInt(env.LOG_INCIDENT_RETENTION_DAYS,30,1,365),maxScopeEvidence:boundedInt(env.LOG_INCIDENT_MAX_SCOPE_EVIDENCE,512,32,2048)};
}
export type IncidentLogSettings=ReturnType<typeof getIncidentLogSettings>;

export function getDiagnosticLogSettings(env:NodeJS.ProcessEnv=process.env) {
  const maxMinutes=boundedInt(env.LOG_DIAGNOSTIC_MAX_DURATION_MINUTES,60,1,60);
  return {enabled:env.LOG_DIAGNOSTICS_ENABLED?.trim().toLowerCase()!=='false',
    allowGlobal:env.LOG_DIAGNOSTIC_ALLOW_GLOBAL?.trim().toLowerCase()==='true',
    defaultMinutes:Math.min(maxMinutes,boundedInt(env.LOG_DIAGNOSTIC_DEFAULT_DURATION_MINUTES,15,1,60)),maxMinutes,
    flightEnabled:env.LOG_FLIGHT_RECORDER_ENABLED?.trim().toLowerCase()!=='false',
    flightWindowMs:boundedInt(env.LOG_FLIGHT_RECORDER_WINDOW_SECONDS,300,10,600)*1000,
    flightMaxBytes:boundedInt(env.LOG_FLIGHT_RECORDER_MAX_MEMORY_MB,32,1,64)*1048576};
}
export type DiagnosticLogSettings=ReturnType<typeof getDiagnosticLogSettings>;
