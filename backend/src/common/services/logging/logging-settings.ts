import { AppLogLevel, LOG_LEVEL_ORDER } from './log-entry.interface';

/** Runtime settings; only console level and retention can be changed from Infrastructure.
 * Default DB retention is 180 days (6 months); local disk spool retention is capped at 24 hours. */
let retentionDays = Number(process.env.LOG_RETENTION_DAYS ?? 180);
if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 365) retentionDays = 180;
export function getRetentionDays(): number { return retentionDays; }
export function setRetentionDays(days: number): void {
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error('invalid_log_retention_days');
  retentionDays = days;
}


/** Environment-only threshold. Defaults to TRACE so all levels (fatal through trace)
 * are persisted into the shared application database unless explicitly restricted. */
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
    shutdownTimeoutMs: boundedInt(env.LOG_SHUTDOWN_FLUSH_TIMEOUT_MS, 10000, 100, 60_000),
    retryMs: boundedInt(env.LOG_WRITE_RETRY_INTERVAL_MS, 1000, 100, 60_000),
    crashPersistence: env.LOG_CRASH_PERSISTENCE_ENABLED?.trim().toLowerCase() !== 'false',
  };
}
export type LogWriterSettings = ReturnType<typeof getWriterSettings>;

/** Dedicated DB log index settings. Source spool lives on disk at most 24 hours; DB stores 6 months. */
export function getHotLogSettings(env: NodeJS.ProcessEnv = process.env) {
  return {
    enabled: env.LOG_HOT_STORAGE_ENABLED?.trim().toLowerCase() !== 'false',
    retentionHours: boundedInt(env.LOG_HOT_RETENTION_HOURS, 24, 24, 168),
    diskRetentionHours: boundedInt(env.LOG_DISK_RETENTION_HOURS, 24, 1, 24),
    intervalMs: boundedInt(env.LOG_INDEX_INTERVAL_MS, 1000, 250, 60_000),
    batchSize: boundedInt(env.LOG_INDEX_BATCH_SIZE, 500, 1, 1000),
    busyTimeoutMs: boundedInt(env.LOG_SQLITE_BUSY_TIMEOUT_MS, 5000, 100, 30_000),
    queryTimeoutMs: boundedInt(env.LOG_QUERY_TIMEOUT_MS, 5000, 500, 60_000),
  };
}
export type HotLogSettings = ReturnType<typeof getHotLogSettings>;

/** Database-backed retention and optional PostgreSQL `pg_cron` 6-month truncation schedule. */
export function getDbLogRetentionSettings(env: NodeJS.ProcessEnv = process.env) {
  const rawSchedule = env.LOG_PG_CRON_SCHEDULE?.trim() || '0 0 1 */6 *';
  const pgCronSchedule = /^[0-9*/,\- ]{9,64}$/.test(rawSchedule) ? rawSchedule : '0 0 1 */6 *';
  return {
    diskRetentionHours: boundedInt(env.LOG_DISK_RETENTION_HOURS, 24, 1, 24),
    truncateMonths: boundedInt(env.LOG_DB_TRUNCATE_MONTHS, 6, 1, 12),
    pgCronEnabled: env.LOG_PG_CRON_ENABLED?.trim().toLowerCase() !== 'false',
    pgCronSchedule,
    pgCronJobName: 'al_hakim_log_truncate_6m',
  };
}
export type DbLogRetentionSettings = ReturnType<typeof getDbLogRetentionSettings>;

/** Disk source cutoff day (capped at 24 hours so local spool never outlives its 24h ceiling). */
export function hotSourceCutoffDay(now = Date.now()): string {
  return new Date(now - getDbLogRetentionSettings().diskRetentionHours * 3_600_000).toISOString().slice(0, 10);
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
  return {enabled:env.LOG_INCIDENT_TRACKING_ENABLED?.trim().toLowerCase()!=='false',retentionDays:boundedInt(env.LOG_INCIDENT_RETENTION_DAYS,180,1,365),maxScopeEvidence:boundedInt(env.LOG_INCIDENT_MAX_SCOPE_EVIDENCE,512,32,2048)};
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

export const streamLimits = {
  LOG_STREAM_BATCH_INTERVAL_MS: [100, 1, 1000],
  LOG_STREAM_BATCH_SIZE: [100, 1, 1000],
  LOG_STREAM_BATCH_MAX_BYTES: [262144, 32768, 262144],
  LOG_STREAM_ACK_TIMEOUT_MS: [5000, 100, 60000],
  LOG_STREAM_RECONNECT_MIN_MS: [500, 100, 60000],
  LOG_STREAM_RECONNECT_MAX_MS: [30000, 100, 60000],
} as const;

export function streamSettings(env: NodeJS.ProcessEnv = process.env) {
  const get = (key: keyof typeof streamLimits) => {
    const [fallback,min,max] = streamLimits[key];
    return boundedInt(env[key],fallback,min,max);
  };
  return {
    enabled: env.LOG_STREAM_ENABLED?.trim() !== 'false',
    interval: get('LOG_STREAM_BATCH_INTERVAL_MS'),
    count: get('LOG_STREAM_BATCH_SIZE'),
    bytes: get('LOG_STREAM_BATCH_MAX_BYTES'),
    timeout: get('LOG_STREAM_ACK_TIMEOUT_MS'),
    min: get('LOG_STREAM_RECONNECT_MIN_MS'),
    max: get('LOG_STREAM_RECONNECT_MAX_MS'),
  };
}
