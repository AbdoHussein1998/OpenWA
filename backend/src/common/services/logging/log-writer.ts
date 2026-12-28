import { randomUUID } from 'node:crypto';
import { readdirSync, lstatSync, writeSync, mkdirSync, promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { hostname } from 'node:os';
import * as path from 'node:path';
import { AppLogLevel, LOG_LEVEL_ORDER, type ApplicationLogEntry } from './log-entry.interface';
import { boundLogEntry, MAX_LOG_ENTRY_BYTES } from './log-entry-budget';
import { getWriterSettings, type LogWriterSettings } from './logging-settings';
import { LogPriorityBuffer, type PendingLogRecord } from './log-priority-buffer';
import { isOpenLogFile, isPendingArchiveFile, isQuarantinedLogFile, newLogSegment } from './log-segment.manager';
import { LogDiskBudget, admission, sampleDiskSync } from './log-disk-budget';
import { recordSegmentOwner, clearSegmentOwner } from './log-segment-recovery';
import { persistEmergencyRecord } from './log-emergency-writer';

const INSTANCE_ID = (process.env.LOG_INSTANCE_ID || hostname()).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100) || 'backend';
const BOOT_ID = randomUUID();
const utcDay = () => new Date().toISOString().slice(0, 10);
const counters = (): Record<AppLogLevel, number> => ({ fatal: 0, error: 0, warn: 0, info: 0, debug: 0, verbose: 0, trace: 0 });

/** Never route writer failures back into LoggerService. Only static reason codes are allowed. */
export function emergencyLog(reason: string): void {
  try { process.stderr.write(`[al-hakim-logging-emergency] ${reason.replace(/[^a-zA-Z0-9_. -]/g, '_').slice(0, 160)}\n`); }
  catch { /* logging must not throw into business execution */ }
}

interface Segment {
  names: ReturnType<typeof newLogSegment>;
  handle: FileHandle;
  day: string;
  openedAt: number;
  bytes: number;
  dirty: boolean;
}

/** One serialized async I/O loop, one open ordinary segment, one charged in-flight record.
 * .open is never eligible for archival. A failed/uncertain segment is retained, not appended again. */
export class DailyNdjsonWriter {
  readonly instanceId = INSTANCE_ID;
  readonly bootId = BOOT_ID;
  private active?: Segment;
  private current?: PendingLogRecord;
  private readonly queue: LogPriorityBuffer;
  private readonly disk: LogDiskBudget;
  private pressureDropped = 0;
  private task?: Promise<void>;
  private retry?: ReturnType<typeof setTimeout>;
  private timer?: ReturnType<typeof setInterval>;
  onAppend?: (name: string, offset: number, bytes: number, level: AppLogLevel) => void;
  private notify(file: string, offset: number, bytes: number, level: AppLogLevel) {
    try { this.onAppend?.(path.basename(file), offset, bytes, level); }
    catch { emergencyLog('log_notification_failed'); }
  }
  private sealRequested = false;
  private syncRequested = false;
  private failed = false;
  private lastFailure?: string;
  private dropped = 0;
  private accepted = 0;
  private written = 0;
  private writeFailures = 0;
  private emergencyWritten = 0;
  private emergencyFailures = 0;
  private uncertainSegments = 0;
  private readonly droppedByLevel = counters();

  constructor(readonly directory = path.resolve(process.env.LOG_ARCHIVE_DIR || './data/log-spool'),
    readonly settings: LogWriterSettings = getWriterSettings()) {
    this.disk = new LogDiskBudget(directory);
    this.queue = new LogPriorityBuffer(settings.maxQueueBytes, settings.reserveBytes, level => this.recordDrop(level));
  }

  private recordDrop(level: AppLogLevel): void {
    this.dropped++;
    if (LOG_LEVEL_ORDER.includes(level)) this.droppedByLevel[level]++;
    if (this.dropped === 1 || this.dropped % 1000 === 0) emergencyLog('archive_events_dropped');
  }
  private failure(reason: string): void {
    this.failed = true; this.lastFailure = reason; this.writeFailures++;
    if (this.writeFailures === 1 || this.writeFailures % 100 === 0) emergencyLog(reason);
  }

  write(entry: ApplicationLogEntry): void {
    try {
      const day = entry.timestamp.slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !LOG_LEVEL_ORDER.includes(entry.level)) {
        this.recordDrop(entry.level); return;
      }
      const content = Buffer.from(JSON.stringify(boundLogEntry(entry)) + '\n');
      if (content.length > MAX_LOG_ENTRY_BYTES) { this.recordDrop(entry.level); return; }
      if (entry.level === 'fatal' && this.settings.crashPersistence) {
        // Same canonical event ID, no second copy in ordinary queue. If the write is uncertain,
        // preserve the .open evidence and do not blindly replay it.
        try {
          mkdirSync(this.directory,{recursive:true,mode:0o700});
          const sample=sampleDiskSync(this.directory);
          if (!admission(sample,content.length,entry.level,this.disk.settings)) { this.pressureDropped++; this.recordDrop(entry.level); this.emergencyFailures++; emergencyLog('fatal_disk_budget_exceeded'); return; }
          const file = persistEmergencyRecord(this.directory, day, this.instanceId, this.bootId, content);
          this.notify(file,content.length,content.length,'fatal');
          this.accepted++; this.written++; this.emergencyWritten++; this.disk.invalidate();
        } catch {
          this.emergencyFailures++; this.recordDrop(entry.level); this.failure('emergency_persistence_failed');
          try { writeSync(2, '[al-hakim-logging-emergency] fatal_record_persistence_failed\n'); } catch { /* best effort */ }
        }
        return;
      }
      if (!this.queue.offer({ day, level: entry.level, content })) return;
      this.accepted++;
      this.startTimer();
      this.kick();
    } catch { this.recordDrop(entry.level); this.failure('archive_write_failed'); }
  }

  private startTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.active?.dirty) this.syncRequested = true;
      this.rotate();
      if (this.syncRequested) this.kick();
    }, this.settings.syncIntervalMs);
    this.timer.unref();
  }
  private kick(): void {
    if (this.task || this.retry) return;
    this.task = Promise.resolve().then(() => this.pump()).catch(() => {
      this.failure('archive_io_failed');
      // A failed open keeps the charged in-flight record for retry. Failed writes are
      // uncertain and accounted for inside pump; never append to a damaged segment.
      this.retry = setTimeout(() => { this.retry = undefined; this.kick(); }, this.settings.retryMs);
      this.retry.unref();
    }).finally(() => {
      this.task = undefined;
      if (!this.retry && (this.current || this.queue.size || this.sealRequested || this.syncRequested)) this.kick();
    });
  }

  private async open(day: string): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const names = newLogSegment(this.directory, day, this.instanceId, this.bootId);
    recordSegmentOwner(names.open);
    let handle: FileHandle;
    try { handle=await fs.open(names.open,'wx',0o600); } catch(e) { clearSegmentOwner(names.open); throw e; }
    this.active = { names, handle, day, openedAt: Date.now(), bytes: 0, dirty: false };
  }
  private expired(segment: Segment): boolean {
    return Date.now() - segment.openedAt >= this.settings.rotationMs;
  }
  private async quarantine(segment: Segment): Promise<void> {
    this.uncertainSegments++;
    try { await segment.handle.close(); } catch { /* preserve .open */ }
    // Even if rename fails, .open is excluded from automatic archival.
    try { await fs.rename(segment.names.open, segment.names.quarantine); clearSegmentOwner(segment.names.open); this.notify(segment.names.quarantine,segment.bytes,0,"error"); } catch { /* preserve .open */ }
  }
  private async seal(): Promise<void> {
    const segment = this.active;
    if (!segment) return;
    this.active = undefined;
    try {
      await segment.handle.sync();
      await segment.handle.close();
      await fs.rename(segment.names.open, segment.names.sealed);
      clearSegmentOwner(segment.names.open);
      this.notify(segment.names.sealed,segment.bytes,0,"info");
    } catch (error) { await this.quarantine(segment); throw error; }
  }
  private async pump(): Promise<void> {
    for (;;) {
      // Service periodic sync even during sustained traffic, not only after the queue drains.
      if (this.syncRequested) {
        this.syncRequested = false;
        const segment = this.active;
        if (segment?.dirty) {
          try { await segment.handle.sync(); segment.dirty = false; }
          catch (error) { this.active = undefined; await this.quarantine(segment); throw error; }
        }
      }
      this.current ??= this.queue.take();
      const record = this.current;
      if (!record) {
        if (this.sealRequested || (this.active && (this.expired(this.active) || this.active.day !== utcDay()))) {
          this.sealRequested = false;
          await this.seal();
          continue; // events may have arrived during sync/close/rename
        }
        this.failed = false;
        return;
      }
      if (!this.active) await fs.mkdir(this.directory,{recursive:true,mode:0o700});
      if (!(await this.disk.allows(record.content.length,record.level))) {
        this.pressureDropped++; this.recordDrop(record.level); this.current=undefined; this.queue.complete(); continue;
      }
      if (this.active && (this.active.day !== record.day || this.expired(this.active) ||
        this.active.bytes + record.content.length > this.settings.maxSegmentBytes)) await this.seal();
      if (!this.active) await this.open(record.day);
      const segment = this.active!;
      try {
        // FileHandle.write can be partial. Continue from the returned byte offset.
        let offset = 0;
        while (offset < record.content.length) {
          const { bytesWritten } = await segment.handle.write(record.content, offset, record.content.length - offset, null);
          if (bytesWritten <= 0) throw new Error('zero_byte_log_write');
          offset += bytesWritten;
        }
        segment.bytes += record.content.length; segment.dirty = true;
        this.notify(segment.names.open,segment.bytes,record.content.length,record.level);
        this.written++; this.disk.add(record.content.length); this.failed = false;
      } catch (error) {
        this.active = undefined;
        this.recordDrop(record.level);
        await this.quarantine(segment);
        throw error;
      } finally { this.current = undefined; this.queue.complete(); }
    }
  }

  /** Rotation uses writer age and byte limit; UTC-day boundaries remain compatible with V1. */
  rotate(): void {
    if (this.active && (this.active.day !== utcDay() || this.expired(this.active))) this.sealRequested = true;
    if (this.sealRequested) this.kick();
  }
  async drainClosedSegments(): Promise<void> {
    // Only sealed names are visible to the archiver. Never wait on an unbounded producer stream.
  }
  async flush(): Promise<void> {
    if (this.retry) { clearTimeout(this.retry); this.retry = undefined; }
    this.sealRequested = true;
    this.kick();
    await this.task;
    if (this.failed || this.queue.size || this.active || this.sealRequested) throw new Error('log_flush_incomplete');
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
  }
  /** Bound shutdown wait (not a cancellation of OS I/O). Preserve exit-code semantics. */
  async flushWithin(timeoutMs = this.settings.shutdownTimeoutMs): Promise<boolean> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const ok = await Promise.race([this.flush().then(() => true, () => false),
        new Promise<boolean>(resolve => { timeout = setTimeout(() => resolve(false), timeoutMs); })]);
      if (!ok) emergencyLog('log_shutdown_flush_incomplete');
      return ok;
    } finally { if (timeout) clearTimeout(timeout); }
  }
  getActiveFile(): string | undefined { return this.active?.names.open; }
  /** Cheap counters for periodic monitoring: no synchronous directory traversal. */
  getCounters() { return { queueBytes: this.queue.bytes, queueCapacityBytes: this.settings.maxQueueBytes, dropped: this.dropped,
    writeFailures: this.writeFailures, diskPressureDropped: this.pressureDropped }; }
  getStatus() {
    let backlogFiles = 0, backlogBytes = 0, openFiles = 0, quarantineFiles = 0, unsealedBytes = 0;
    let scanFailed = false;
    try {
      const today = utcDay();
      for (const file of readdirSync(this.directory)) {
        const pending = isPendingArchiveFile(file, today), open = isOpenLogFile(file), quarantined = isQuarantinedLogFile(file);
        if (!pending && !open && !quarantined) continue;
        try {
          const stat = lstatSync(path.join(this.directory, file));
          if (!stat.isFile()) continue;
          if (pending) { backlogFiles++; backlogBytes += stat.size; }
          else { unsealedBytes += stat.size; if (open) openFiles++; else quarantineFiles++; }
        } catch { /* concurrent seal/unlink */ }
      }
    } catch (error) { scanFailed = (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
    return { instanceId: this.instanceId, bootId: this.bootId, directory: this.directory,
      activeDate: this.active?.day, writerFailed: this.failed || scanFailed, dropped: this.dropped, lastFailure: this.lastFailure,
      backlogFiles, backlogBytes, openFiles, quarantineFiles, unsealedBytes, scanFailed,
      queueBytes: this.queue.bytes, queueCapacityBytes: this.settings.maxQueueBytes, queuedEvents: this.queue.size,
      droppedByLevel: { ...this.droppedByLevel }, acceptedEvents: this.accepted, writtenEvents: this.written,
      writeFailures: this.writeFailures, emergencyWritten: this.emergencyWritten, emergencyFailures: this.emergencyFailures,
      uncertainSegments: this.uncertainSegments, diskPressureDropped: this.pressureDropped, diskBudget: this.disk.status() };
  }
}

export const applicationLogWriter = new DailyNdjsonWriter();
