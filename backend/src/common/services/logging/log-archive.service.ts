import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { createGunzip, createGzip } from 'node:zlib';
import type { DataSource } from 'typeorm';
import { LogArchiveCatalog, segmentArchiveId, type LogArchiveRecord } from './log-archive-catalog';
import { archiveDirectory, coldUsage } from './log-filesystem-archive';
import { frameLogChunk } from './log-hot-storage';
import { applicationLogWriter, emergencyLog } from './log-writer';
import { isOpenLogFile, isPendingArchiveFile, isQuarantinedLogFile, isSealedLogFile } from './log-segment.manager';
import { sanitizeLogText } from './log-sanitizer';
import { LoggerService } from '../logger.service';
import type { AppLogLevel } from './log-entry.interface';
import { getArchiveSettings, getDbLogRetentionSettings, getRetentionDays, getStorageLevel } from './logging-settings';
import { sampleDisk, admission } from './log-disk-budget';
import { inspectSegment, quarantineOpen, quarantineSealed, recoverQuarantine, readRecoveryManifest } from './log-segment-recovery';
import { fromSqlBool, fromSqlNumber, isPostgresDataSource, runLogQuery, toSqlDate } from './log-sql.helper';

export interface ArchiveStatus {
  retentionDays: number;
  archiveLevel: AppLogLevel;
  consoleLevel: string;
  pendingDates: string[];
  backlogBytes: number;
  writerFailed: boolean;
  droppedEvents: number;
  writer: Omit<ReturnType<typeof applicationLogWriter.getStatus>, 'directory'>;
  archiveCatalogAvailable: boolean;
  /** Deprecated wire alias; reports database catalog availability. */
  databaseAvailable: boolean;
  lastArchiveAt: string | null;
  lastCleanupAt: string | null;
  nextCleanupUtc: string;
  failureReason: string | null;
  storage?: Record<string, unknown>;
}

interface ArchiveDbRow {
  id: string;
  segmentKey: string;
  dateUtc: string;
  instanceId: string;
  status: string;
  sha256: string;
  entryCount: unknown;
  uncompressedBytes: unknown;
  compressedBytes: unknown;
  firstEventAt: Date | string | null;
  lastEventAt: Date | string | null;
  createdAt: Date | string;
  completedAt: Date | string | null;
}

const toIso = (v: Date | string | null | undefined): string | null => {
  if (!v) return null;
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.toISOString() : null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

const toRecord = (row: ArchiveDbRow): LogArchiveRecord => {
  const compressedBytes = Math.max(1, fromSqlNumber(row.compressedBytes));
  const createdAt = toIso(row.createdAt) ?? new Date().toISOString();
  return {
    id: row.id,
    segmentKey: row.segmentKey,
    dateUtc: row.dateUtc,
    instanceId: row.instanceId,
    archiveVersion: 2,
    status: 'complete',
    sha256: row.sha256,
    entryCount: fromSqlNumber(row.entryCount),
    uncompressedBytes: fromSqlNumber(row.uncompressedBytes),
    compressedBytes,
    chunkCount: Math.ceil(compressedBytes / (256 * 1024)),
    firstEventAt: toIso(row.firstEventAt),
    lastEventAt: toIso(row.lastEventAt),
    createdAt,
    completedAt: toIso(row.completedAt) ?? createdAt,
  };
};

/**
 * Unified database-backed operational log archival and 24-hour disk lifecycle service.
 *
 * - Stores segment archive metadata (`log_archives`) and log rows (`log_events`) in the
 *   shared `data` TypeORM database (PostgreSQL / SQLite), matching `Session` and `Message`.
 * - Removes local sealed spool files once every line is committed in `log_events` and
 *   recorded in `log_archives`, keeping disk usage within the 24-hour ceiling.
 * - Imports and retires any legacy `cold/*.ndjson.gz` files older than 24 hours.
 */
@Injectable()
export class LogArchiveService implements OnModuleInit, OnModuleDestroy {
  private readonly settings = getArchiveSettings();
  private readonly dbRetention = getDbLogRetentionSettings();
  private storageStatus: Record<string, unknown> = {};
  private recoveryFailures = 0;
  private recoveredSegments = 0;
  private recoveryCursor = '';
  private archiveCursor = '';
  private stopped = false;
  private interval?: ReturnType<typeof setInterval>;
  private busy = false;
  private lastCleanupAt: string | null = null;
  private lastArchiveAt: string | null = null;
  private failureReason: string | null = null;
  private readonly legacyCatalog = new LogArchiveCatalog(archiveDirectory(applicationLogWriter.directory));
  private readonly retryAfter = new Map<string, { failures: number; nextAttemptMs: number }>();

  constructor(@InjectDataSource('data') private readonly dataSource: DataSource) {}

  private get pg(): boolean {
    return isPostgresDataSource(this.dataSource);
  }

  onModuleInit(): void {
    // Best-effort background maintenance. A transient storage failure must not affect Nest boot.
    void this.runMaintenance();
    this.interval = setInterval(() => {
      void this.runMaintenance();
    }, this.settings.maintenanceMs);
    this.interval.unref?.();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.interval) clearInterval(this.interval);
    // The database ingestion hook drains the writer after module destruction.
  }

  async runMaintenance(): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      applicationLogWriter.rotate();
      await applicationLogWriter.drainClosedSegments();
      await this.recoverSegments();
      await this.commitAndExpireSealedFiles();
      await this.migrateAndExpireLegacyColdFiles();
      try {
        await this.cleanupRetention();
        this.lastCleanupAt = new Date().toISOString();
      } catch {
        this.failureReason = 'retention_cleanup_failed';
        emergencyLog('log_retention_cleanup_failed');
      }
      await this.checkStoragePressure();
    } catch {
      this.failureReason = 'archive_maintenance_failed';
      emergencyLog('archive_maintenance_failed');
    } finally {
      this.busy = false;
    }
  }

  /** All sealed prior UTC-date segments pending disk cleanup. */
  async pendingFiles(): Promise<string[]> {
    const directory = applicationLogWriter.directory;
    let names: string[];
    try {
      names = await fs.readdir(directory);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const today = new Date().toISOString().slice(0, 10);
    return names.filter(name => isPendingArchiveFile(name, today)).sort();
  }

  private async sealedFiles(): Promise<string[]> {
    const directory = applicationLogWriter.directory;
    let names: string[];
    try {
      names = await fs.readdir(directory);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    return names.filter(isSealedLogFile).sort();
  }

  /** Commit metadata into `log_archives` once `log_ingestion_checkpoints.complete` confirms DB ingestion, then unlink. */
  private async commitAndExpireSealedFiles(): Promise<void> {
    const files = await this.sealedFiles();
    const known = new Set(files);
    for (const name of this.retryAfter.keys()) if (!known.has(name)) this.retryAfter.delete(name);
    const index = files.findIndex(name => name > this.archiveCursor);
    const ordered = index < 0 ? files : [...files.slice(index), ...files.slice(0, index)];

    let attempted = 0;
    for (const filename of ordered) {
      if (this.stopped || attempted >= this.settings.maintenanceLimit) break;
      this.archiveCursor = filename;
      const scheduled = this.retryAfter.get(filename);
      if (scheduled && scheduled.nextAttemptMs > Date.now()) continue;
      attempted++;
      try {
        await this.commitOneSealedFile(filename);
        this.retryAfter.delete(filename);
      } catch {
        this.failureReason = 'archive_db_commit_failed';
        const failures = (scheduled?.failures || 0) + 1;
        const delay = Math.min(60 * 60_000, 60_000 * 2 ** Math.min(failures - 1, 6));
        this.retryAfter.set(filename, { failures, nextAttemptMs: Date.now() + delay });
        emergencyLog('archive_db_commit_failed_pending_file_retained');
      }
    }
    if (!this.retryAfter.size && this.failureReason === 'archive_db_commit_failed') {
      this.failureReason = null;
    }
  }

  private async isSegmentIngested(segmentKey: string): Promise<boolean> {
    const rows = await runLogQuery<Array<{ complete: unknown }>>(
      this.dataSource,
      this.pg,
      `SELECT "complete" FROM "log_ingestion_checkpoints" WHERE "sourceKey" = ?`,
      [`file:${segmentKey}`],
    );
    return rows.length > 0 && fromSqlBool(rows[0].complete);
  }

  private async commitOneSealedFile(segmentKey: string): Promise<void> {
    const fullPath = path.join(applicationLogWriter.directory, segmentKey);
    const st = await fs.lstat(fullPath).catch(() => null);
    if (!st?.isFile()) return;

    // Wait until LogHotStorageService has durably committed every complete line of this segment.
    const ingested = await this.isSegmentIngested(segmentKey);
    if (!ingested) return;

    const info = await inspectSegment(fullPath, segmentKey.slice(0, 10));
    const id = segmentArchiveId(segmentKey);
    const now = new Date();
    const pg = this.pg;
    await runLogQuery(
      this.dataSource,
      pg,
      `INSERT INTO "log_archives" (
        "id","segmentKey","dateUtc","instanceId","status","sha256",
        "entryCount","uncompressedBytes","compressedBytes",
        "firstEventAt","lastEventAt","createdAt","completedAt"
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT ("segmentKey") DO NOTHING`,
      [
        id,
        segmentKey,
        segmentKey.slice(0, 10),
        segmentKey.split('.')[1] ?? 'unknown',
        'complete',
        info.sha,
        info.count,
        info.bytes,
        Math.max(1, info.bytes),
        toSqlDate(info.first, pg),
        toSqlDate(info.last, pg),
        toSqlDate(now, pg),
        toSqlDate(now, pg),
      ],
    );
    this.lastArchiveAt = now.toISOString();

    // Confirmed committed in `log_events` and `log_archives` — safe to remove from local disk immediately.
    await fs.unlink(fullPath).catch(() => undefined);
    // Clean up any stale `.owner` marker that might linger alongside old segments.
    await fs.unlink(`${fullPath}.open.owner`).catch(() => undefined);
  }

  /** Import any legacy filesystem `cold/*.ndjson.gz` records into the DB, then remove local cold files. */
  private async migrateAndExpireLegacyColdFiles(): Promise<void> {
    const coldDir = archiveDirectory(applicationLogWriter.directory);
    const exists = await fs.lstat(coldDir).catch(() => null);
    if (!exists?.isDirectory()) return;

    const snap = await this.legacyCatalog.scan();
    for (const row of snap.rows.slice(0, this.settings.maintenanceLimit)) {
      if (this.stopped) break;
      try {
        if (!(await this.legacyCatalog.verify(row))) continue;
        const source = Readable.from(this.legacyCatalog.chunks(row));
        const gunzip = createGunzip();
        source.on('error', err => gunzip.destroy(err));
        source.pipe(gunzip);
        let carry: Buffer = Buffer.alloc(0);
        let discarding = false;
        const lines: string[] = [];
        try {
          for await (const part of gunzip) {
            const data = Buffer.concat([carry, Buffer.from(part)]);
            const framed = frameLogChunk(data, discarding);
            carry = Buffer.from(data.subarray(framed.consumed));
            discarding = framed.discarding;
            lines.push(...framed.lines);
            if (lines.length >= 200) {
              await this.insertRawLines(lines.splice(0, lines.length));
            }
          }
          if (lines.length) await this.insertRawLines(lines);
        } finally {
          source.destroy();
          gunzip.destroy();
        }
        const pg = this.pg;
        await runLogQuery(
          this.dataSource,
          pg,
          `INSERT INTO "log_archives" (
            "id","segmentKey","dateUtc","instanceId","status","sha256",
            "entryCount","uncompressedBytes","compressedBytes",
            "firstEventAt","lastEventAt","createdAt","completedAt"
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT ("segmentKey") DO NOTHING`,
          [
            row.id,
            row.segmentKey,
            row.dateUtc,
            row.instanceId,
            'complete',
            row.sha256,
            row.entryCount,
            row.uncompressedBytes,
            row.compressedBytes,
            toSqlDate(row.firstEventAt ? new Date(row.firstEventAt) : null, pg),
            toSqlDate(row.lastEventAt ? new Date(row.lastEventAt) : null, pg),
            toSqlDate(new Date(row.createdAt), pg),
            toSqlDate(new Date(row.completedAt), pg),
          ],
        );
        await this.legacyCatalog.remove(row);
      } catch {
        emergencyLog('legacy_cold_archive_migration_failed');
      }
    }
  }

  private async insertRawLines(lines: string[]): Promise<void> {
    if (!lines.length) return;
    const pg = this.pg;
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    try {
      for (const line of lines) {
        let e: Record<string, unknown>;
        try {
          e = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
        const eventId = typeof e.eventId === 'string' && /^[A-Za-z0-9_.+:-]{1,160}$/.test(e.eventId) ? e.eventId : null;
        const ts = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN;
        if (!eventId || !Number.isFinite(ts) || typeof e.level !== 'string') continue;
        const text = (v: unknown) => (typeof v === 'string' && v.length <= 160 ? v : null);
        const seq = typeof e.sequenceNumber === 'number' && Number.isSafeInteger(e.sequenceNumber) && e.sequenceNumber >= 0 ? e.sequenceNumber : 0;
        const error = e.error && typeof e.error === 'object' ? (e.error as Record<string, unknown>) : {};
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
            eventId, ts, text(e.bootId) ?? '', seq, e.level,
            text(e.component) ?? text(e.context), text(e.eventType),
            text(e.sessionId), text(e.incidentId), text(e.correlationId), text(e.requestId),
            text(e.operationId), text(e.engineGenerationId), text(e.connectionAttemptId),
            text(e.browserInstanceId), text(e.browserProviderId), text(e.proxyId),
            text(e.jobId), text(e.installationId), text(error.code), text(e.status), line,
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
  }

  async verifyHotArchive(row: LogArchiveRecord): Promise<boolean> {
    const found = await this.getArchive(row.id);
    return found !== null && found.status === 'complete';
  }

  /** Streams verified gzipped NDJSON directly from `log_events` in the shared `data` database. */
  async *compressedChunks(id: string, known?: LogArchiveRecord): AsyncGenerator<Buffer> {
    const row = known ?? (await this.getArchive(id));
    if (!row || row.id !== id) throw new Error('archive_not_found');

    const dayStart = Date.parse(`${row.dateUtc}T00:00:00.000Z`);
    const dayEnd = dayStart + 86_400_000;
    const bootId = row.segmentKey.split('.')[2] ?? '';
    const pg = this.pg;

    const gzip = createGzip();
    let done = false;
    let streamError: unknown;
    const produce = (async () => {
      try {
        let lastRowId = 0;
        for (;;) {
          const rows = await runLogQuery<Array<{ rowId: unknown; record: string }>>(
            this.dataSource,
            pg,
            bootId && /^[0-9a-f-]{36}$/i.test(bootId)
              ? `SELECT "rowId", "record" FROM "log_events" WHERE "rowId" > ? AND "ts" >= ? AND "ts" < ? AND "bootId" = ? ORDER BY "rowId" ASC LIMIT 500`
              : `SELECT "rowId", "record" FROM "log_events" WHERE "rowId" > ? AND "ts" >= ? AND "ts" < ? ORDER BY "rowId" ASC LIMIT 500`,
            bootId && /^[0-9a-f-]{36}$/i.test(bootId) ? [lastRowId, dayStart, dayEnd, bootId] : [lastRowId, dayStart, dayEnd],
          );
          if (!rows.length) break;
          for (const item of rows) {
            if (gzip.destroyed) break;
            if (!gzip.write(item.record + '\n')) {
              await new Promise<void>(resolve => {
                const doneWait = () => {
                  gzip.removeListener('close', doneWait);
                  gzip.removeListener('error', doneWait);
                  gzip.removeListener('drain', doneWait);
                  resolve();
                };
                gzip.once('drain', doneWait);
                gzip.once('close', doneWait);
                gzip.once('error', doneWait);
              });
            }
          }
          if (gzip.destroyed) break;
          lastRowId = fromSqlNumber(rows[rows.length - 1].rowId);
        }
        gzip.end();
      } catch (err) {
        streamError = err;
        gzip.destroy(err instanceof Error ? err : new Error('archive_stream_failed'));
      } finally {
        done = true;
      }
    })();

    try {
      for await (const chunk of gzip) {
        yield Buffer.from(chunk as Uint8Array);
      }
      await produce;
      if (streamError) throw streamError;
    } finally {
      if (!done) gzip.destroy();
    }
  }

  async hotArchivePage(_minDay: string, _afterId: string): Promise<LogArchiveRecord[]> {
    // All events are ingested directly from spool into `log_events`; no cold-file backfill loop needed.
    return [];
  }

  async getArchive(id: string): Promise<LogArchiveRecord | null> {
    const rows = await runLogQuery<ArchiveDbRow[]>(
      this.dataSource,
      this.pg,
      `SELECT * FROM "log_archives" WHERE "id" = ?`,
      [id],
    );
    return rows.length ? toRecord(rows[0]) : null;
  }

  async listArchives(
    dateUtc?: string,
  ): Promise<Array<Pick<LogArchiveRecord, 'id' | 'dateUtc' | 'instanceId' | 'entryCount' | 'compressedBytes' | 'completedAt'>>> {
    const rows = await runLogQuery<ArchiveDbRow[]>(
      this.dataSource,
      this.pg,
      dateUtc
        ? `SELECT * FROM "log_archives" WHERE "dateUtc" = ? ORDER BY "dateUtc" DESC, "completedAt" DESC LIMIT 150`
        : `SELECT * FROM "log_archives" ORDER BY "dateUtc" DESC, "completedAt" DESC LIMIT 150`,
      dateUtc ? [dateUtc] : [],
    );
    return rows.map(r => {
      const rec = toRecord(r);
      return {
        id: rec.id,
        dateUtc: rec.dateUtc,
        instanceId: rec.instanceId,
        entryCount: rec.entryCount,
        compressedBytes: rec.compressedBytes,
        completedAt: rec.completedAt,
      };
    });
  }

  /** Historical view reads directly from `log_events` in the shared `data` database (up to 6 months). */
  async searchHistory(day: string, limit = 200, sessionId?: string, incidentId?: string): Promise<unknown[]> {
    const startMs = Date.parse(`${day}T00:00:00.000Z`);
    const endMs = startMs + 86_400_000;
    const where: string[] = ['"ts" >= ?', '"ts" < ?'];
    const args: unknown[] = [startMs, endMs];
    if (sessionId) {
      where.push('"sessionId" = ?');
      args.push(sessionId);
    }
    if (incidentId) {
      where.push('"incidentId" = ?');
      args.push(incidentId);
    }
    args.push(limit);
    const rows = await runLogQuery<Array<{ record: string }>>(
      this.dataSource,
      this.pg,
      `SELECT "record" FROM "log_events" WHERE ${where.join(' AND ')} ORDER BY "ts" ASC, "bootId" ASC, "sequenceNo" ASC, "eventId" ASC LIMIT ?`,
      args,
    );
    return rows
      .map(r => {
        try {
          return JSON.parse(r.record) as unknown;
        } catch {
          return null;
        }
      })
      .filter((item): item is unknown => item !== null);
  }

  /**
   * Enforce strict 24-hour local disk lifetime for checkpoints of deleted spool files
   * and age out expired `log_archives` rows beyond the 6-month DB retention window.
   */
  async cleanupRetention(now = Date.now()): Promise<number> {
    const pg = this.pg;
    const diskCutoffMs = now - this.dbRetention.diskRetentionHours * 3_600_000;
    const dbCutoffDay = new Date(now - getRetentionDays() * 86_400_000).toISOString().slice(0, 10);
    const checkpointCutoffDay = new Date(diskCutoffMs - 86_400_000).toISOString().slice(0, 10);

    let removed = 0;
    // Remove stale DB archive metadata past 6 months (when pg_cron hasn't already truncated it).
    await runLogQuery(
      this.dataSource,
      pg,
      `DELETE FROM "log_archives" WHERE "dateUtc" < ?`,
      [dbCutoffDay],
    );
    // Remove ingestion checkpoints older than the 24h+grace disk window.
    await runLogQuery(
      this.dataSource,
      pg,
      `DELETE FROM "log_ingestion_checkpoints" WHERE "day" < ?`,
      [checkpointCutoffDay],
    );

    // Ensure no `.quarantine`, `.recovery.json`, or orphan `.owner` file outlives 24 hours once ingested.
    const directory = applicationLogWriter.directory;
    const active = applicationLogWriter.getActiveFile();
    const names = await fs.readdir(directory).catch(() => [] as string[]);
    for (const name of names) {
      if (this.stopped) break;
      const fullPath = path.join(directory, name);
      if (fullPath === active || fullPath === `${active}.owner`) continue;
      const st = await fs.lstat(fullPath).catch(() => null);
      if (!st?.isFile() || st.mtimeMs >= diskCutoffMs) continue;

      if (name.endsWith('.owner')) {
        await fs.unlink(fullPath).catch(() => undefined);
        removed++;
        continue;
      }
      if (name.endsWith('.recovery.json')) {
        const source = fullPath.slice(0, -'.recovery.json'.length);
        const exists = await fs.lstat(source).catch(() => null);
        if (!exists) {
          await fs.unlink(fullPath).catch(() => undefined);
          removed++;
        }
        continue;
      }
      if (isQuarantinedLogFile(name)) {
        const manifest = await readRecoveryManifest(fullPath);
        const sealedKey = manifest?.recoveredFile;
        if (sealedKey && (await this.isSegmentIngested(sealedKey))) {
          await fs.unlink(fullPath).catch(() => undefined);
          await fs.unlink(`${fullPath}.recovery.json`).catch(() => undefined);
          removed++;
        }
      }
    }
    return removed;
  }

  private async recoverSegments(): Promise<void> {
    const directory = applicationLogWriter.directory;
    const active = applicationLogWriter.getActiveFile();
    const diskCutoffMs = Date.now() - this.dbRetention.diskRetentionHours * 3_600_000;
    const names = (await fs.readdir(directory).catch(() => [] as string[]))
      .filter(n => isOpenLogFile(n) || isQuarantinedLogFile(n))
      .sort();
    const start = names.findIndex(n => n > this.recoveryCursor);
    const ordered = start < 0 ? names : [...names.slice(start), ...names.slice(0, start)];

    for (const name of ordered.slice(0, this.settings.maintenanceLimit)) {
      if (this.stopped) break;
      this.recoveryCursor = name;
      const source = path.join(directory, name);
      if (source === active) continue;
      try {
        if (isOpenLogFile(name)) {
          const st = await fs.lstat(source).catch(() => null);
          const staleOtherBoot =
            st?.isFile() === true &&
            st.mtimeMs < diskCutoffMs &&
            !name.includes(`.${applicationLogWriter.bootId}.`);
          await quarantineOpen(directory, name, staleOtherBoot);
          continue;
        }
        const existing = await readRecoveryManifest(source);
        if (!existing) {
          const sample = await sampleDisk(directory);
          const stat = await fs.lstat(source);
          if (!admission(sample, stat.size, 'error', this.settings)) continue;
          const recovered = await recoverQuarantine(directory, name);
          if (recovered.recoveredFile) {
            const file = recovered.recoveredFile;
            const size = (await fs.stat(path.join(directory, file))).size;
            applicationLogWriter.onAppend?.(file, size, 0, 'info');
          }
          this.recoveredSegments++;
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.recoveryFailures++;
          emergencyLog('log_segment_recovery_failed');
        }
      }
    }
  }

  private async checkStoragePressure(): Promise<void> {
    try {
      const sample = await sampleDisk(applicationLogWriter.directory);
      const coldBytes = await coldUsage(archiveDirectory(applicationLogWriter.directory));
      this.storageStatus = {
        ...sample,
        coldBytes,
        diskRetentionHours: this.dbRetention.diskRetentionHours,
        spoolMaxBytes: this.settings.spoolMaxBytes,
        archiveMaxBytes: this.settings.archiveMaxBytes,
        minFreeBytes: this.settings.minFreeBytes,
        quarantineMaxBytes: this.settings.quarantineMaxBytes,
        pressure: !admission(sample, 1, 'info', this.settings),
        quarantineOverBudget: sample.quarantineBytes > this.settings.quarantineMaxBytes,
        recoveredSegments: this.recoveredSegments,
        recoveryFailures: this.recoveryFailures,
        retrySegments: this.retryAfter.size,
        archiveDestination: 'database',
        databaseType: this.dataSource.options.type,
      };
      if (this.storageStatus.pressure) emergencyLog('log_spool_capacity_pressure');
      if (this.storageStatus.quarantineOverBudget) emergencyLog('log_quarantine_capacity_pressure');
    } catch {
      this.storageStatus = { scanFailed: true };
    }
  }

  async status(): Promise<ArchiveStatus> {
    const { directory: _directory, ...writer } = applicationLogWriter.getStatus();
    let pendingDates: string[] = [];
    let backlogBytes = writer.backlogBytes;
    let retainedSourceFiles = 0;
    let retainedSourceBytes = 0;
    let available = false;
    let latest = this.lastArchiveAt;

    try {
      await this.dataSource.query('SELECT 1');
      available = true;
      const files = await this.sealedFiles();
      const pending: string[] = [];
      let bytes = 0;
      for (const name of files) {
        const st = await fs.lstat(path.join(applicationLogWriter.directory, name)).catch(() => null);
        if (!st?.isFile()) continue;
        if (await this.isSegmentIngested(name)) {
          retainedSourceFiles++;
          retainedSourceBytes += st.size;
        } else {
          pending.push(name);
          bytes += st.size;
        }
      }
      pendingDates = [...new Set(pending.map(n => n.slice(0, 10)))];
      backlogBytes = bytes;
      const latestRows = await runLogQuery<Array<{ completedAt: Date | string | null }>>(
        this.dataSource,
        this.pg,
        `SELECT MAX("completedAt") AS "completedAt" FROM "log_archives"`,
      );
      const dbLatest = toIso(latestRows[0]?.completedAt);
      if (dbLatest && (!latest || dbLatest > latest)) latest = dbLatest;
    } catch {
      available = false;
    }

    return {
      retentionDays: getRetentionDays(),
      archiveLevel: getStorageLevel(),
      consoleLevel: LoggerService.getLogLevel(),
      pendingDates,
      backlogBytes,
      writerFailed: writer.writerFailed,
      droppedEvents: writer.dropped,
      writer,
      archiveCatalogAvailable: available,
      databaseAvailable: available,
      lastArchiveAt: latest,
      lastCleanupAt: this.lastCleanupAt,
      nextCleanupUtc: new Date(new Date().setUTCHours(24, 0, 0, 0)).toISOString(),
      failureReason: !available
        ? 'log_database_unavailable'
        : this.failureReason
          ? sanitizeLogText(this.failureReason)
          : null,
      storage: {
        ...this.storageStatus,
        archiveDestination: 'database',
        databaseType: this.dataSource.options.type,
        diskRetentionHours: this.dbRetention.diskRetentionHours,
        retainedSourceFiles,
        retainedSourceBytes,
        backlogClassificationAvailable: available,
      },
    };
  }
}
