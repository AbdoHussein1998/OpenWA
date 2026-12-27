import { existsSync, lstatSync, unlinkSync, rmdirSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { DataSource } from 'typeorm';
import { isPostgresDataSource, runLogQuery, sqlBool, toSqlDate } from './log-sql.helper';

export interface LegacyBackfillResult {
  found: boolean;
  migratedEvents: number;
  migratedCheckpoints: number;
  removed: boolean;
  error: string | null;
}

interface LegacyEventRow {
  row_id: number;
  event_id: string;
  ts: number;
  boot_id: string;
  sequence_no: number;
  level: string;
  component: string | null;
  event_type: string | null;
  session_id: string | null;
  incident_id: string | null;
  correlation_id: string | null;
  request_id: string | null;
  operation_id: string | null;
  engine_generation_id: string | null;
  connection_attempt_id: string | null;
  browser_instance_id: string | null;
  provider_id: string | null;
  proxy_id: string | null;
  job_id: string | null;
  installation_id: string | null;
  error_code: string | null;
  status: string | null;
  record: string;
}

interface LegacyCheckpointRow {
  source_key: string;
  day: string;
  byte_offset: number;
  discarding: number;
  invalid_count: number;
  identity: string;
  complete: number;
}

type SqliteDb = {
  prepare(sql: string): {
    all(...args: unknown[]): unknown[];
    get(...args: unknown[]): unknown;
  };
  close(): void;
};

const BATCH = 500;

/**
 * One-time idempotent startup backfill from the retired `application-logs.sqlite`
 * sidecar into the shared `data` database (`log_events` and `log_ingestion_checkpoints`).
 * Removes the SQLite sidecar and WAL/SHM files only after every batch commits cleanly.
 * Incident projections are re-derived automatically from `log_events` in the `data` DB.
 */
export async function backfillLegacyHotSqlite(
  dataSource: DataSource,
  sqliteFilename: string,
): Promise<LegacyBackfillResult> {
  if (!existsSync(sqliteFilename)) {
    return { found: false, migratedEvents: 0, migratedCheckpoints: 0, removed: false, error: null };
  }
  const st = lstatSync(sqliteFilename);
  if (!st.isFile() || st.isSymbolicLink()) {
    return { found: true, migratedEvents: 0, migratedCheckpoints: 0, removed: false, error: 'unsafe_legacy_sqlite_path' };
  }

  const pg = isPostgresDataSource(dataSource);
  const Driver = createRequire(__filename)('better-sqlite3') as new (
    file: string,
    opts: { readonly: boolean },
  ) => SqliteDb;

  let legacy: SqliteDb | undefined;
  let migratedEvents = 0;
  let migratedCheckpoints = 0;
  try {
    legacy = new Driver(sqliteFilename, { readonly: true });
    const tables = new Set(
      (legacy.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map(
        t => t.name,
      ),
    );

    if (tables.has('log_events')) {
      let lastRowId = 0;
      for (;;) {
        const rows = legacy
          .prepare(`SELECT * FROM log_events WHERE row_id > ? ORDER BY row_id LIMIT ?`)
          .all(lastRowId, BATCH) as LegacyEventRow[];
        if (!rows.length) break;

        const runner = dataSource.createQueryRunner();
        await runner.connect();
        await runner.startTransaction();
        try {
          for (const row of rows) {
            await runLogQuery(
              runner,
              pg,
              `INSERT INTO "log_events" (
                "eventId","ts","bootId","sequenceNo","level","component","eventType",
                "sessionId","incidentId","correlationId","requestId","operationId",
                "engineGenerationId","connectionAttemptId","browserInstanceId","providerId",
                "proxyId","jobId","installationId","errorCode","status","record"
              ) VALUES (${Array(22).fill('?').join(',')}) ON CONFLICT ("eventId") DO NOTHING`,
              [
                row.event_id,
                row.ts,
                row.boot_id,
                row.sequence_no,
                row.level,
                row.component,
                row.event_type,
                row.session_id,
                row.incident_id,
                row.correlation_id,
                row.request_id,
                row.operation_id,
                row.engine_generation_id,
                row.connection_attempt_id,
                row.browser_instance_id,
                row.provider_id,
                row.proxy_id,
                row.job_id,
                row.installation_id,
                row.error_code,
                row.status,
                row.record,
              ],
            );
          }
          await runner.commitTransaction();
        } catch (err) {
          await runner.rollbackTransaction().catch(() => undefined);
          throw err;
        } finally {
          await runner.release();
        }
        migratedEvents += rows.length;
        lastRowId = rows[rows.length - 1].row_id;
      }
    }

    if (tables.has('log_ingestion_checkpoints')) {
      const checkpoints = legacy
        .prepare(`SELECT * FROM log_ingestion_checkpoints`)
        .all() as LegacyCheckpointRow[];
      const now = toSqlDate(new Date(), pg);
      const runner = dataSource.createQueryRunner();
      await runner.connect();
      await runner.startTransaction();
      try {
        for (const cp of checkpoints) {
          await runLogQuery(
            runner,
            pg,
            `INSERT INTO "log_ingestion_checkpoints" (
              "sourceKey","day","byteOffset","discarding","invalidCount","identity","complete","updatedAt"
            ) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT ("sourceKey") DO NOTHING`,
            [
              cp.source_key,
              cp.day,
              cp.byte_offset,
              sqlBool(Boolean(cp.discarding), pg),
              cp.invalid_count,
              cp.identity,
              sqlBool(Boolean(cp.complete), pg),
              now,
            ],
          );
          migratedCheckpoints++;
        }
        await runner.commitTransaction();
      } catch (err) {
        await runner.rollbackTransaction().catch(() => undefined);
        throw err;
      } finally {
        await runner.release();
      }
    }

    legacy.close();
    legacy = undefined;

    for (const file of [sqliteFilename, `${sqliteFilename}-wal`, `${sqliteFilename}-shm`]) {
      try {
        if (existsSync(file)) unlinkSync(file);
      } catch {
        return { found: true, migratedEvents, migratedCheckpoints, removed: false, error: 'legacy_sqlite_unlink_failed' };
      }
    }
    try {
      const parent = dirname(sqliteFilename);
      if (readdirSync(parent).length === 0) rmdirSync(parent);
    } catch {
      /* ignore non-empty or non-removable directory */
    }
    return { found: true, migratedEvents, migratedCheckpoints, removed: true, error: null };
  } catch (error) {
    return {
      found: true,
      migratedEvents,
      migratedCheckpoints,
      removed: false,
      error: error instanceof Error ? error.message.slice(0, 160) : 'legacy_sqlite_backfill_failed',
    };
  } finally {
    try {
      legacy?.close();
    } catch {
      /* ignore */
    }
  }
}
