import { LogStream } from './log-stream';
import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DataSource, QueryRunner } from 'typeorm';
import type { AdminLogEvent, LiveBatch, LogStatistics } from './log-admin-query';
import { LOG_LEVEL_ORDER } from './log-entry.interface';
import { encodeHotCursor, type HotQuery } from './log-hot-query';
import { frameLogChunk } from './log-hot-storage';
import { DB_FILTER_COLUMNS } from './log-hot-storage.schema';
import type { IncidentQuery } from './log-incident-query';
import { LogDbIncidentService } from './log-db-incident.service';
import { backfillLegacyHotSqlite, type LegacyBackfillResult } from './log-legacy-backfill';
import { ensureLogPgCronJob, type PgCronStatus } from './log-pg-cron';
import { isOpenLogFile, isQuarantinedLogFile, isSealedLogFile } from './log-segment.manager';
import { fromSqlBool, fromSqlNumber, isPostgresDataSource, runLogQuery, sqlBool, toSqlDate } from './log-sql.helper';
import { applicationLogWriter, emergencyLog } from './log-writer';
import {
  getDbLogRetentionSettings,
  getHotLogSettings,
  getIncidentLogSettings,
  getRetentionDays,
} from './logging-settings';

interface DbCheckpoint {
  byteOffset: number;
  discarding: boolean;
  invalidCount: number;
  identity: string;
  complete: boolean;
}

const READ_BYTES = 256 * 1024;
const SCAN_BYTES = 8 * 1024 * 1024;
const INSERT_CHUNK = 40; // 40 * 22 = 880 bind params (safe on SQLite's 999 limit & PostgreSQL)
const PRUNE_INTERVAL_MS = 5 * 60_000;

const shortText = (v: unknown): string | null => (typeof v === 'string' && v.length <= 160 ? v : null);
const validEventId = (v: unknown): string | null =>
  typeof v === 'string' && /^[A-Za-z0-9_.+:-]{1,160}$/.test(v) ? v : null;
const dayAt = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * Database-backed operational log storage and query service using the shared `data`
 * TypeORM connection (PostgreSQL or SQLite), following the same entity pattern as
 * `Session` and `Message`. Replaces the standalone `application-logs.sqlite` worker.
 *
 * - Local NDJSON spool files serve solely as a crash-safe non-blocking write buffer
 *   (removed once ingested and capped at 24 hours on disk).
 * - All log levels (`fatal` through `trace`) are persisted into `log_events`.
 * - Database retention is 6 months (`pg_cron` TRUNCATE when available; rolling DELETE fallback).
 */
@Injectable()
export class LogHotStorageService implements OnModuleInit, OnModuleDestroy {
  readonly settings = getHotLogSettings();
  readonly incidentSettings = getIncidentLogSettings();
  readonly retentionSettings = getDbLogRetentionSettings();
  readonly incidents: LogDbIncidentService;

  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private serial = Promise.resolve();
  private recovery = true;
  private draining = false;
  private progress = 0;
  private readonly stream = new LogStream(
    (name, offset) => this.enqueue(() => this.deliver(name, offset)),
    () => {
      this.recovery = true;
    },
  );

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.serial.then(work);
    this.serial = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async deliver(name: string, target: number): Promise<number> {
    if (this.stopped || this.draining) throw Error('logging_closed');
    await this.initializeOnce();
    let last = -1;
    while (!this.stopped && !this.draining) {
      const range = { name, target, committed: -1 };
      await this.scanSpool(applicationLogWriter.directory, Date.now(), range);
      if (range.committed >= target) return range.committed;
      if (range.committed <= last) throw Error('log_checkpoint_unconfirmed');
      last = range.committed;
    }
    throw Error('logging_closed');
  }

  private failed = false;
  private initialized = false;
  private nextFile = '';
  private lastPruneAt = 0;
  private pgCronStatus: PgCronStatus = {
    mode: 'rolling-delete',
    available: false,
    registered: false,
    jobName: null,
    schedule: null,
    error: null,
  };
  private backfillResult: LegacyBackfillResult = {
    found: false,
    migratedEvents: 0,
    migratedCheckpoints: 0,
    removed: false,
    error: null,
  };
  private scanState = {
    scannedAt: null as string | null,
    pendingFiles: 0,
    failedFiles: 0,
    quarantineFiles: 0,
    scanFailed: false,
    invalidRecords: 0,
    lastIndexedEventAt: null as string | null,
  };
  private lastIncidentStatus: {
    enabled: boolean;
    cursor: number;
    latestRowId: number;
    projectionPending: boolean;
    lostRows: number;
    overflowScopes: number;
    retentionDays: number;
    projectionFailed: boolean;
  } | null = null;

  constructor(@InjectDataSource('data') private readonly dataSource: DataSource) {
    this.incidents = new LogDbIncidentService(dataSource, this.incidentSettings);
  }

  private get pg(): boolean {
    return isPostgresDataSource(this.dataSource);
  }

  private dbCutoffMs(now = Date.now()): number {
    return now - getRetentionDays() * 86_400_000;
  }

  onModuleInit(): void {
    if (this.settings.enabled) {
      if (this.stream.settings.enabled) {
        applicationLogWriter.onAppend = this.stream.append;
        this.stream.start();
      }
      this.schedule(0);
    }
  }

  private schedule(delay: number): void {
    if (this.stopped || this.draining) return;
    this.timer = setTimeout(() => {
      void this.enqueue(() => this.tick());
    }, delay);
    this.timer.unref();
  }

  private async initializeOnce(): Promise<void> {
    if (this.initialized) return;
    await this.incidents.ensureProjectionRow();
    this.pgCronStatus = await ensureLogPgCronJob(this.dataSource, this.retentionSettings);

    const legacySqlitePath = resolve(
      process.env.LOG_HOT_STORAGE_DIR || join(applicationLogWriter.directory, 'hot'),
      'application-logs.sqlite',
    );
    this.backfillResult = await backfillLegacyHotSqlite(this.dataSource, legacySqlitePath);
    if (this.backfillResult.error) {
      emergencyLog('legacy_sqlite_backfill_failed');
    }
    this.initialized = true;
  }

  private async tick(): Promise<void> {
    if (this.stopped || this.draining) return;
    try {
      await this.initializeOnce();
      if (!this.stream.connected || this.recovery) {
        this.recovery = false;
        const state = await this.scanSpool(applicationLogWriter.directory);
        if (state.scanFailed || state.failedFiles || (state.pendingFiles && this.progress)) this.recovery = true;
      }
      if (this.incidentSettings.enabled) {
        try {
          await this.incidents.project();
          this.lastIncidentStatus = { ...(await this.incidents.status()), projectionFailed: false };
        } catch {
          this.lastIncidentStatus = {
            ...(this.lastIncidentStatus ?? {
              enabled: true,
              cursor: 0,
              latestRowId: 0,
              projectionPending: true,
              lostRows: 0,
              overflowScopes: 0,
              retentionDays: this.incidentSettings.retentionDays,
            }),
            projectionFailed: true,
          };
        }
      }
      if (Date.now() - this.lastPruneAt >= PRUNE_INTERVAL_MS) {
        this.lastPruneAt = Date.now();
        await this.pruneDatabase();
      }
      await this.refreshStats();
      this.failed = false;
    } catch {
      if (!this.failed) emergencyLog('log_db_ingest_unavailable');
      this.failed = true;
    } finally {
      if (this.failed) this.recovery = true;
      this.schedule(this.failed ? Math.max(5000, this.settings.intervalMs) : this.settings.intervalMs);
    }
  }

  private async loadCheckpoint(runner: QueryRunner, sourceKey: string): Promise<DbCheckpoint | null> {
    const rows = await runLogQuery<
      Array<{
        byteOffset: unknown;
        discarding: unknown;
        invalidCount: unknown;
        identity: string;
        complete: unknown;
      }>
    >(
      runner,
      this.pg,
      `SELECT "byteOffset", "discarding", "invalidCount", "identity", "complete" FROM "log_ingestion_checkpoints" WHERE "sourceKey" = ?`,
      [sourceKey],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      byteOffset: fromSqlNumber(row.byteOffset),
      discarding: fromSqlBool(row.discarding),
      invalidCount: fromSqlNumber(row.invalidCount),
      identity: row.identity ?? '',
      complete: fromSqlBool(row.complete),
    };
  }

  private async saveCheckpoint(runner: QueryRunner, sourceKey: string, day: string, cp: DbCheckpoint): Promise<void> {
    const pg = this.pg;
    await runLogQuery(
      runner,
      pg,
      `INSERT INTO "log_ingestion_checkpoints" (
        "sourceKey", "day", "byteOffset", "discarding", "invalidCount", "identity", "complete", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT ("sourceKey") DO UPDATE SET
        "byteOffset" = excluded."byteOffset",
        "discarding" = excluded."discarding",
        "invalidCount" = excluded."invalidCount",
        "identity" = excluded."identity",
        "complete" = excluded."complete",
        "updatedAt" = excluded."updatedAt"`,
      [
        sourceKey,
        day,
        cp.byteOffset,
        sqlBool(cp.discarding, pg),
        cp.invalidCount,
        cp.identity,
        sqlBool(cp.complete, pg),
        toSqlDate(new Date(), pg),
      ],
    );
  }

  private async insertLines(runner: QueryRunner, lines: string[], cutoffMs: number, day: string): Promise<number> {
    let invalid = 0;
    const rows: unknown[][] = [];

    for (const line of lines) {
      let e: Record<string, unknown>;
      try {
        e = JSON.parse(line) as Record<string, unknown>;
      } catch {
        invalid++;
        continue;
      }
      if (!e || typeof e !== 'object' || Array.isArray(e)) {
        invalid++;
        continue;
      }
      const eventId = validEventId(e.eventId);
      const ts = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN;
      if (!eventId || !Number.isFinite(ts) || dayAt(ts) !== day || !LOG_LEVEL_ORDER.some(l => l === e.level)) {
        invalid++;
        continue;
      }
      if (ts < cutoffMs) continue;
      const sequence =
        typeof e.sequenceNumber === 'number' && Number.isSafeInteger(e.sequenceNumber) && e.sequenceNumber >= 0
          ? e.sequenceNumber
          : 0;
      const error = e.error && typeof e.error === 'object' ? (e.error as Record<string, unknown>) : {};
      rows.push([
        eventId,
        ts,
        shortText(e.bootId) ?? '',
        sequence,
        e.level as string,
        shortText(e.component) ?? shortText(e.context),
        shortText(e.eventType),
        shortText(e.sessionId),
        shortText(e.incidentId),
        shortText(e.correlationId),
        shortText(e.requestId),
        shortText(e.operationId),
        shortText(e.engineGenerationId),
        shortText(e.connectionAttemptId),
        shortText(e.browserInstanceId),
        shortText(e.browserProviderId),
        shortText(e.proxyId),
        shortText(e.jobId),
        shortText(e.installationId),
        shortText(error.code),
        shortText(e.status),
        line,
      ]);
    }

    const pg = this.pg;
    const rowPlaceholder = `(${Array(22).fill('?').join(',')})`;
    for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
      const slice = rows.slice(i, i + INSERT_CHUNK);
      const valuesSql = slice.map(() => rowPlaceholder).join(',');
      const flatParams = slice.flat();
      await runLogQuery(
        runner,
        pg,
        `INSERT INTO "log_events" (
          "eventId","ts","bootId","sequenceNo","level","component","eventType",
          "sessionId","incidentId","correlationId","requestId","operationId",
          "engineGenerationId","connectionAttemptId","browserInstanceId","providerId",
          "proxyId","jobId","installationId","errorCode","status","record"
        ) VALUES ${valuesSql} ON CONFLICT ("eventId") DO NOTHING`,
        flatParams,
      );
    }
    return invalid;
  }

  async scanSpool(directory: string, now = Date.now(), range?: { name: string; target: number; committed: number }) {
    this.progress = 0;
    const cutoffMs = this.dbCutoffMs(now);
    const minDay = dayAt(cutoffMs);
    let names: string[];
    try {
      names = range ? [range.name] : readdirSync(directory);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') names = [];
      else {
        this.scanState = { ...this.scanState, scanFailed: true };
        return this.scanState;
      }
    }

    const files = names
      .filter(n => n.slice(0, 10) >= minDay && (isSealedLogFile(n) || isOpenLogFile(n) || isQuarantinedLogFile(n)))
      .sort();
    const start = files.findIndex(n => n > this.nextFile);
    const ordered = start < 0 ? files : [...files.slice(start), ...files.slice(0, start)];

    let remaining = SCAN_BYTES;
    let pendingFiles = 0;
    let failedFiles = 0;

    for (const name of ordered) {
      if (this.stopped) break;
      if (remaining <= 0) {
        pendingFiles++;
        continue;
      }
      if (!range) this.nextFile = name;
      const sourceKey = 'file:' + name.replace(/\.(?:open|quarantine)$/, '');
      const filename = join(directory, name);
      let fd: number | undefined;
      try {
        const st = lstatSync(filename);
        if (!st.isFile() || st.isSymbolicLink()) {
          failedFiles++;
          continue;
        }
        fd = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.ino !== st.ino || stat.dev !== st.dev) {
          failedFiles++;
          continue;
        }
        const identity = `${stat.dev}:${stat.ino}`;

        const runner = this.dataSource.createQueryRunner();
        await runner.connect();
        try {
          const existing = await this.loadCheckpoint(runner, sourceKey);
          const cp: DbCheckpoint = existing ?? {
            byteOffset: 0,
            discarding: false,
            invalidCount: 0,
            identity,
            complete: false,
          };
          if (range && cp.identity === identity) range.committed = cp.byteOffset;
          if (cp.complete && cp.identity === identity && stat.size === cp.byteOffset) {
            continue;
          }
          // If an inode was replaced by salvage/recovery on the same key with a smaller file, reset safely.
          const effectiveCp: DbCheckpoint =
            existing && existing.identity !== identity
              ? { byteOffset: 0, discarding: false, invalidCount: existing.invalidCount, identity, complete: false }
              : cp;
          if (stat.size < effectiveCp.byteOffset) {
            failedFiles++;
            continue;
          }
          const end = range && isOpenLogFile(name) ? Math.min(range.target, stat.size) : stat.size;
          const length = Math.min(
            range ? this.stream.settings.bytes : READ_BYTES,
            remaining,
            end - effectiveCp.byteOffset,
          );
          if (length < 0) continue;
          if (!length) {
            // A file that was fully read while `.open` and later sealed with no extra bytes (or is empty)
            // must transition to `complete = true` so LogArchiveService can commit & remove it from disk.
            if (!isOpenLogFile(name) && !effectiveCp.complete) {
              await runner.startTransaction();
              try {
                await this.saveCheckpoint(runner, sourceKey, name.slice(0, 10), {
                  ...effectiveCp,
                  complete: true,
                });
                await runner.commitTransaction();
                if (range) range.committed = effectiveCp.byteOffset;
              } catch (err) {
                await runner.rollbackTransaction().catch(() => undefined);
                throw err;
              }
            }
            continue;
          }
          const buf = Buffer.allocUnsafe(length);
          const bytes = readSync(fd, buf, 0, length, effectiveCp.byteOffset);
          remaining -= bytes;
          const final = !isOpenLogFile(name) && effectiveCp.byteOffset + bytes === stat.size;
          const framed = frameLogChunk(
            buf.subarray(0, bytes),
            effectiveCp.discarding,
            final,
            range ? this.stream.settings.count : this.settings.batchSize,
          );

          await runner.startTransaction();
          try {
            const invalid = await this.insertLines(runner, framed.lines, cutoffMs, name.slice(0, 10));
            const offset = effectiveCp.byteOffset + framed.consumed;
            await this.saveCheckpoint(runner, sourceKey, name.slice(0, 10), {
              byteOffset: offset,
              discarding: framed.discarding,
              invalidCount: effectiveCp.invalidCount + invalid + framed.invalid,
              identity,
              complete: final && offset === stat.size,
            });
            await runner.commitTransaction();
            this.progress += framed.consumed;
            if (range) range.committed = offset;
          } catch (err) {
            await runner.rollbackTransaction().catch(() => undefined);
            throw err;
          }
          if (effectiveCp.byteOffset + framed.consumed < stat.size) pendingFiles++;
        } finally {
          await runner.release();
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') pendingFiles++;
        else failedFiles++;
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    }

    if (range) {
      if (failedFiles) throw Error('log_ingest_failed');
      return this.scanState;
    }
    this.scanState = {
      ...this.scanState,
      scannedAt: new Date().toISOString(),
      pendingFiles,
      failedFiles,
      quarantineFiles: files.filter(isQuarantinedLogFile).length,
      scanFailed: false,
    };
    return this.scanState;
  }

  private async pruneDatabase(now = Date.now()): Promise<void> {
    if (this.pgCronStatus.mode === 'pg_cron') {
      // Truncation every 6 months is owned by pg_cron; keep incidents tidy only if desired.
      return;
    }
    const cutoffMs = this.dbCutoffMs(now);
    const pg = this.pg;
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      await this.incidents.notePrunedRows(runner, cutoffMs);
      await runLogQuery(
        runner,
        pg,
        `DELETE FROM "log_events" WHERE "rowId" IN (SELECT "rowId" FROM "log_events" WHERE "ts" < ? ORDER BY "rowId" ASC LIMIT 5000)`,
        [cutoffMs],
      );
      await runner.commitTransaction();
    } catch {
      await runner.rollbackTransaction().catch(() => undefined);
    } finally {
      await runner.release();
    }
    await this.incidents.prune(now).catch(() => undefined);
  }

  private async refreshStats(): Promise<void> {
    const pg = this.pg;
    const minDay = dayAt(this.dbCutoffMs());
    const invalidRows = await runLogQuery<Array<{ n: unknown }>>(
      this.dataSource,
      pg,
      `SELECT COALESCE(SUM("invalidCount"), 0) AS "n" FROM "log_ingestion_checkpoints" WHERE "day" >= ?`,
      [minDay],
    );
    const latestRows = await runLogQuery<Array<{ ts: unknown }>>(
      this.dataSource,
      pg,
      `SELECT MAX("ts") AS "ts" FROM "log_events"`,
    );
    const latestTs = latestRows[0]?.ts;
    this.scanState = {
      ...this.scanState,
      invalidRecords: fromSqlNumber(invalidRows[0]?.n),
      lastIndexedEventAt: latestTs == null ? null : new Date(fromSqlNumber(latestTs)).toISOString(),
    };
  }

  status() {
    const writer = applicationLogWriter.getStatus();
    const issues: string[] = [];
    const stream = this.stream.status();
    if (this.settings.enabled && stream.mode === 'reconnecting') issues.push('transport_offline');
    if (stream.pendingRecords) issues.push('delivery_pending');
    if (!this.settings.enabled) issues.push('disabled');
    if (this.failed || !this.initialized) issues.push('index_unavailable_or_initializing');
    const age = this.scanState.scannedAt ? Math.max(0, Date.now() - Date.parse(this.scanState.scannedAt)) : null;
    if (!this.stream.connected && (age === null || age > Math.max(5000, this.settings.intervalMs * 3)))
      issues.push('scan_stale');
    if (this.scanState.scanFailed || this.scanState.failedFiles) issues.push('source_scan_failed');
    if (this.scanState.pendingFiles) issues.push('source_backlog');
    if (this.scanState.quarantineFiles || writer.uncertainSegments) issues.push('uncertain_segments');
    if (this.scanState.invalidRecords) issues.push('invalid_records');
    if (this.backfillResult.error) issues.push('legacy_sqlite_backfill_failed');
    if (writer.dropped || writer.writerFailed || writer.scanFailed || writer.emergencyFailures) {
      issues.push('writer_loss_or_failure');
    }
    if (writer.queuedEvents) issues.push('writer_queue_pending');

    return {
      enabled: this.settings.enabled,
      stream: {
        ...stream,
        mode: this.settings.enabled ? stream.mode : 'disabled',
        recovery: this.settings.enabled && this.recovery,
      },
      storageBackend: 'database',
      databaseType: this.dataSource.options.type,
      retentionHours: this.settings.retentionHours,
      retentionDays: getRetentionDays(),
      retentionMonths: this.retentionSettings.truncateMonths,
      diskRetentionHours: this.retentionSettings.diskRetentionHours,
      retentionMode: this.pgCronStatus.mode,
      pgCronJobName: this.pgCronStatus.jobName,
      pgCronSchedule: this.pgCronStatus.schedule,
      pgCronRegistered: this.pgCronStatus.registered,
      pgCronError: this.pgCronStatus.error,
      available: this.settings.enabled && !this.failed && this.initialized,
      completeness: issues.length ? 'partial' : 'best_effort',
      issues,
      scanAgeMs: age,
      archiveSweepAt: this.scanState.scannedAt,
      failedArchives: 0,
      backfill: this.backfillResult,
      ...this.scanState,
      incidents: this.lastIncidentStatus ?? undefined,
    };
  }

  private assertReadable(): void {
    if (!this.settings.enabled || this.failed || this.stopped) {
      throw new Error('log_db_storage_unavailable');
    }
  }

  async search(query: HotQuery) {
    this.assertReadable();
    const pg = this.pg;
    const snapshot =
      query.cursor?.snapshot ??
      fromSqlNumber(
        (
          await runLogQuery<Array<{ n: unknown }>>(
            this.dataSource,
            pg,
            `SELECT COALESCE(MAX("rowId"), 0) AS "n" FROM "log_events"`,
          )
        )[0]?.n,
      );

    const args: unknown[] = [query.from, query.to, snapshot];
    const where: string[] = ['"ts" >= ?', '"ts" < ?', '"rowId" <= ?'];
    for (const [field, value] of Object.entries(query.filters)) {
      const column = DB_FILTER_COLUMNS[field as keyof typeof DB_FILTER_COLUMNS];
      if (!column) throw new Error('invalid_filter');
      if (field === 'incidentId') {
        where.push(
          '("incidentId" = ? OR "eventId" IN (SELECT "eventId" FROM "log_incident_links" WHERE "incidentId" = ?))',
        );
        args.push(value, value);
      } else {
        where.push(`"${column}" = ?`);
        args.push(value);
      }
    }
    if (query.cursor) {
      where.push('("ts", "bootId", "sequenceNo", "eventId") < (?, ?, ?, ?)');
      args.push(...query.cursor.last);
    }

    const fetchLimit = Math.min(query.limit, 64);
    args.push(fetchLimit + 1);
    const rows = await runLogQuery<
      Array<{ ts: unknown; bootId: string; sequenceNo: unknown; eventId: string; record: string }>
    >(
      this.dataSource,
      pg,
      `SELECT "ts", "bootId", "sequenceNo", "eventId", "record" FROM "log_events" WHERE ${where.join(' AND ')} ORDER BY "ts" DESC, "bootId" DESC, "sequenceNo" DESC, "eventId" DESC LIMIT ?`,
      args,
    );

    const selected = rows.slice(0, fetchLimit);
    const last = selected[selected.length - 1];
    const eventIds = selected.map(r => r.eventId);
    const incidentMap = new Map<string, string[]>();
    if (eventIds.length) {
      const marks = eventIds.map(() => '?').join(',');
      const linkRows = await runLogQuery<Array<{ eventId: string; incidentId: string }>>(
        this.dataSource,
        pg,
        `SELECT "eventId", "incidentId" FROM "log_incident_links" WHERE "eventId" IN (${marks}) ORDER BY "incidentId" ASC`,
        eventIds,
      );
      for (const link of linkRows) {
        const list = incidentMap.get(link.eventId) ?? [];
        if (list.length < 8) list.push(link.incidentId);
        incidentMap.set(link.eventId, list);
      }
    }

    const events = selected.map(r => {
      const e = JSON.parse(r.record) as AdminLogEvent;
      const ids = incidentMap.get(r.eventId);
      return ids?.length
        ? {
            ...e,
            incidentId:
              e.incidentId ??
              (query.filters.incidentId && ids.includes(query.filters.incidentId) ? query.filters.incidentId : ids[0]),
            incidentIds: ids,
          }
        : e;
    });

    return {
      events,
      nextCursor:
        rows.length > fetchLimit && last
          ? encodeHotCursor({
              from: query.from,
              to: query.to,
              snapshot,
              hash: query.hash,
              last: [fromSqlNumber(last.ts), last.bootId, fromSqlNumber(last.sequenceNo), last.eventId],
            })
          : null,
      from: new Date(query.from).toISOString(),
      to: new Date(query.to).toISOString(),
      snapshot,
      limitApplied: fetchLimit,
      coverage: this.status(),
    };
  }

  async eventDetail(eventId: string, now = Date.now()): Promise<AdminLogEvent | null> {
    this.assertReadable();
    const pg = this.pg;
    const rows = await runLogQuery<Array<{ record: string }>>(
      this.dataSource,
      pg,
      `SELECT "record" FROM "log_events" WHERE "eventId" = ? AND "ts" >= ? AND "ts" < ?`,
      [eventId, this.dbCutoffMs(now), now + 1000],
    );
    if (!rows.length) return null;
    const event = JSON.parse(rows[0].record) as AdminLogEvent;
    const links = await runLogQuery<Array<{ incidentId: string }>>(
      this.dataSource,
      pg,
      `SELECT "incidentId" FROM "log_incident_links" WHERE "eventId" = ? ORDER BY "incidentId" ASC LIMIT 8`,
      [eventId],
    );
    const ids = links.map(x => x.incidentId);
    return ids.length ? { ...event, incidentId: event.incidentId ?? ids[0], incidentIds: ids } : event;
  }

  async statistics(from: number, to: number) {
    this.assertReadable();
    const pg = this.pg;
    const rows = await runLogQuery<Array<{ ts: unknown; level: string }>>(
      this.dataSource,
      pg,
      `SELECT "ts", "level" FROM "log_events" WHERE "ts" >= ? AND "ts" < ? ORDER BY "ts" DESC, "bootId" DESC, "sequenceNo" DESC, "eventId" DESC LIMIT 10001`,
      [from, to],
    );
    const byLevel: Record<string, number> = Object.fromEntries(LOG_LEVEL_ORDER.map(l => [l, 0]));
    const bins = new Map<string, number>();
    for (const r of rows.slice(0, 10000)) {
      if (Object.prototype.hasOwnProperty.call(byLevel, r.level)) byLevel[r.level]++;
      const hour = new Date(Math.floor(fromSqlNumber(r.ts) / 3_600_000) * 3_600_000).toISOString();
      bins.set(hour, (bins.get(hour) ?? 0) + 1);
    }
    const stats: LogStatistics = {
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
      countedEvents: Math.min(rows.length, 10000),
      truncated: rows.length > 10000,
      byLevel,
      hourly: [...bins].sort(([a], [b]) => a.localeCompare(b)).map(([hour, count]) => ({ hour, count })),
    };
    return { ...stats, coverage: this.status() };
  }

  async openLiveFeed() {
    this.assertReadable();
    const read = async (after: number | null): Promise<LiveBatch> => {
      this.assertReadable();
      const pg = this.pg;
      const highRows = await runLogQuery<Array<{ n: unknown }>>(
        this.dataSource,
        pg,
        `SELECT COALESCE(MAX("rowId"), 0) AS "n" FROM "log_events"`,
      );
      const high = fromSqlNumber(highRows[0]?.n);
      if (after === null) return { cursor: high, events: [], gap: false };
      if (after > high || high - after > 4096) return { cursor: high, events: [], gap: true };
      const rows = await runLogQuery<Array<{ rowId: unknown; ts: unknown; record: string }>>(
        this.dataSource,
        pg,
        `SELECT "rowId", "ts", "record" FROM "log_events" WHERE "rowId" > ? ORDER BY "rowId" ASC LIMIT 16`,
        [after],
      );
      const cutoff = this.dbCutoffMs();
      const events = rows.filter(r => fromSqlNumber(r.ts) >= cutoff).map(r => JSON.parse(r.record) as AdminLogEvent);
      return {
        cursor: rows.length ? fromSqlNumber(rows[rows.length - 1].rowId) : after,
        events,
        gap: false,
      };
    };
    return { initial: await read(null), read };
  }

  private incidentCoverage() {
    const hot = this.status();
    const projection = this.lastIncidentStatus;
    const issues = [...hot.issues];
    if (!projection || projection.projectionFailed) issues.push('incident_projection_unavailable_or_failed');
    if (projection?.projectionPending) issues.push('incident_projection_pending');
    if (projection?.lostRows) issues.push('incident_source_rows_expired_before_projection');
    if (projection?.overflowScopes) issues.push('incident_scope_evidence_capped');
    return {
      completeness: issues.length ? 'partial' : 'best_effort',
      issues,
      projection,
      hotRetentionHours: this.settings.retentionHours,
      retentionDays: getRetentionDays(),
    };
  }

  async listIncidents(query: IncidentQuery) {
    if (!this.incidentSettings.enabled || !this.settings.enabled || this.failed) {
      throw new Error('incidents_unavailable');
    }
    const result = await this.incidents.list(query);
    return { ...result, coverage: this.incidentCoverage() };
  }

  async getIncident(incidentId: string, limit: number) {
    if (!this.incidentSettings.enabled || !this.settings.enabled || this.failed) {
      throw new Error('incidents_unavailable');
    }
    const result = await this.incidents.detail(incidentId, limit);
    return result ? { ...result, coverage: this.incidentCoverage() } : null;
  }

  // Nest calls this after module destroy hooks but before TypeORM closes the data connection.
  async beforeApplicationShutdown(): Promise<void> {
    if (this.stopped) return;
    if (!this.settings.enabled) {
      await applicationLogWriter.flushWithin();
      return;
    }
    this.draining = true;
    // The final sweep reads the sealed files directly. Don't enqueue new socket work behind it.
    if (applicationLogWriter.onAppend === this.stream.append) applicationLogWriter.onAppend = undefined;
    if (this.timer) clearTimeout(this.timer);
    const timeout = applicationLogWriter.settings.shutdownTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const drain = this.enqueue(async () => {
        if (this.stopped || !(await applicationLogWriter.flushWithin(timeout))) return false;
        if (this.stopped) return false;
        await this.initializeOnce();
        while (!this.stopped) {
          const state = await this.scanSpool(applicationLogWriter.directory);
          if (state.scanFailed || state.failedFiles) return false;
          if (!state.pendingFiles) return true;
          if (!this.progress) return false;
        }
        return false;
      });
      const ok = await Promise.race([
        drain,
        new Promise<boolean>(resolve => {
          timer = setTimeout(() => resolve(false), timeout);
        }),
      ]);
      if (!ok) emergencyLog('log_database_drain_incomplete');
    } catch {
      emergencyLog('log_database_drain_failed');
    } finally {
      clearTimeout(timer);
      this.stop();
    }
  }

  onModuleDestroy(): void {
    // Keep delivery available for teardown logs until beforeApplicationShutdown.
    if (this.timer) clearTimeout(this.timer);
  }

  private stop(): void {
    if (applicationLogWriter.onAppend === this.stream.append) applicationLogWriter.onAppend = undefined;
    this.stream.close();
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }
}
