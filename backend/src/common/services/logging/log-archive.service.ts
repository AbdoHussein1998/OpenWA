import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { LogArchiveCatalog, segmentArchiveId, type LogArchiveRecord } from './log-archive-catalog';
import { frameLogChunk } from './log-hot-storage';
import { applicationLogWriter, emergencyLog } from './log-writer';
import { isOpenLogFile, isPendingArchiveFile, isSealedLogFile, isQuarantinedLogFile } from './log-segment.manager';
import { sanitizeLogText } from './log-sanitizer';
import { LoggerService } from '../logger.service';
import type { AppLogLevel } from './log-entry.interface';
import { getRetentionDays, getStorageLevel, getHotLogSettings, hotSourceCutoffDay, getArchiveSettings } from './logging-settings';

import { sampleDisk, admission } from './log-disk-budget';
import { InvalidLogSegment, inspectSegment, quarantineOpen, quarantineSealed, recoverQuarantine, readRecoveryManifest } from './log-segment-recovery';
import { archiveDirectory, writeColdArchive, coldUsage } from './log-filesystem-archive';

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
  /** Deprecated wire alias; reports catalog availability, not main SQLite health. */
  databaseAvailable: boolean;
  lastArchiveAt: string | null;
  lastCleanupAt: string | null;
  nextCleanupUtc: string;
  failureReason: string | null;
  storage?: Record<string, unknown>;
}

/**
 * Filesystem-only operational archival. Immutable gzip and manifest publication precedes source removal.
 */
@Injectable()
export class LogArchiveService implements OnModuleInit, OnModuleDestroy {
  private readonly settings = getArchiveSettings();
  private storageStatus: Record<string, unknown> = {};
  private recoveryFailures = 0;
  private recoveredSegments = 0;
  private recoveryCursor = '';
  private archiveCursor = '';
  private stopped = false;
  private interval?: ReturnType<typeof setInterval>;
  private busy = false;
  private cleanupCursor = '';
  private lastCleanupAt: string | null = null;
  private lastArchiveAt: string | null = null;
  private failureReason: string | null = null;
  private readonly catalog = new LogArchiveCatalog(archiveDirectory(applicationLogWriter.directory));
  private catalogInvalid = 0;
  private backfillCatalog?: { at:number; rows:LogArchiveRecord[] };
  private readonly retryAfter = new Map<string, { failures: number; nextAttemptMs: number }>();


  onModuleInit(): void {
    // Best-effort background maintenance. A transient storage failure must not affect Nest boot.
    void this.runMaintenance();
    this.interval = setInterval(() => { void this.runMaintenance(); }, this.settings.maintenanceMs);
    this.interval.unref?.();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.interval) clearInterval(this.interval);
    await applicationLogWriter.flushWithin();
  }


  async runMaintenance(): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      applicationLogWriter.rotate();
      await applicationLogWriter.drainClosedSegments();
      await this.recoverSegments();
      const snapshot = await this.catalog.scan();
      this.catalogInvalid = snapshot.invalid;
      const bySegment = new Map(snapshot.rows.map(row => [row.segmentKey,row]));
      const pending = await this.pendingFiles();
      const known = new Set(pending);
      for (const name of this.retryAfter.keys()) if (!known.has(name)) this.retryAfter.delete(name);
      const index = pending.findIndex(name => name > this.archiveCursor);
      const ordered = index < 0 ? pending : [...pending.slice(index), ...pending.slice(0,index)];
      let attempted = 0;
      for (const filename of ordered) {
        if (this.stopped || attempted >= this.settings.maintenanceLimit) break;
        this.archiveCursor = filename;
        const scheduled = this.retryAfter.get(filename);
        if (scheduled && scheduled.nextAttemptMs > Date.now()) continue;
        attempted++;
        try {
          await this.archiveOne(filename,bySegment.get(filename));
          this.retryAfter.delete(filename);
        } catch (error) {
          if (error instanceof InvalidLogSegment) {
            try { await quarantineSealed(applicationLogWriter.directory,filename); this.retryAfter.delete(filename); emergencyLog('invalid_log_segment_quarantined'); continue; }
            catch { /* retain original and schedule independent retry */ }
          }
          this.failureReason = 'archive_publish_or_verify_failed';
          const failures = (scheduled?.failures || 0) + 1;
          const delay = Math.min(60 * 60_000, 60_000 * 2 ** Math.min(failures - 1, 6));
          this.retryAfter.set(filename, { failures, nextAttemptMs: Date.now() + delay });
          emergencyLog('archive_publish_failed_pending_file_retained');
        }
      }
      if (!this.retryAfter.size) this.failureReason=null;
      {
        try {
          await this.cleanupRetention();
          this.lastCleanupAt = new Date().toISOString();
        } catch {
          this.failureReason = 'retention_cleanup_failed';
          emergencyLog('log_retention_cleanup_failed');
        }
      }
      await this.checkStoragePressure();
    } catch {
      this.failureReason = 'archive_maintenance_failed';
      emergencyLog('archive_maintenance_failed');
    } finally {
      this.busy = false;
    }
  }

  /** All completed prior UTC-date segments, including those from containers whose hostname changed.
   * Immutable publication uses deterministic IDs and exclusive filesystem links. */
  async pendingFiles(): Promise<string[]> {
    const directory = applicationLogWriter.directory;
    let names: string[];
    try { names = await fs.readdir(directory); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const today = new Date().toISOString().slice(0, 10);
    return names.filter(name => isPendingArchiveFile(name, today))
      .sort();
  }

  /** Read/parse before publication. A torn NDJSON record is retained, not discarded. */
  private async fingerprint(filename: string): Promise<{ sha: string; bytes: number; count: number; first: Date | null; last: Date | null }> {
    const result=await inspectSegment(filename,path.basename(filename).slice(0,10));
    if(result.invalid) throw new InvalidLogSegment();
    return result;
  }

  private async archiveOne(segmentKey:string,known?:LogArchiveRecord):Promise<void> {
    const filename=path.join(applicationLogWriter.directory,segmentKey);
    const keepHotSource=getHotLogSettings().enabled&&segmentKey.slice(0,10)>=hotSourceCutoffDay();
    const checksum=await this.fingerprint(filename);
    const id=known?.id??segmentArchiveId(segmentKey);
    let row=known??await this.catalog.get(id);
    if(row){
      if(row.segmentKey!==segmentKey||row.sha256!==checksum.sha||row.uncompressedBytes!==checksum.bytes||row.entryCount!==checksum.count)throw new Error('source_changed_since_commit');
      if(!await this.catalog.verify(row))throw new Error('committed_archive_verification_failed');
    }else{
      // Invalid manifests are evidence of a possible previous commit; avoid creating duplicates until repaired.
      if(this.catalogInvalid)throw new Error('archive_catalog_requires_reconciliation');
      const result=await writeColdArchive(this.catalog.directory,id,filename,checksum,this.settings);
      const after=await this.fingerprint(filename);
      if(after.sha!==checksum.sha||after.bytes!==checksum.bytes)throw new Error('source_mutated_during_archive');
      const now=new Date().toISOString();
      row=await this.catalog.publish({id,segmentKey,dateUtc:segmentKey.slice(0,10),instanceId:segmentKey.split('.')[1],archiveVersion:2,status:'complete',sha256:checksum.sha,
        entryCount:checksum.count,uncompressedBytes:checksum.bytes,...result,firstEventAt:checksum.first?.toISOString()??null,lastEventAt:checksum.last?.toISOString()??null,createdAt:now,completedAt:now});
      this.lastArchiveAt=now;
      this.backfillCatalog=undefined;
    }
    if(!keepHotSource)await fs.unlink(filename);
  }
  async verifyHotArchive(row:LogArchiveRecord):Promise<boolean>{return this.catalog.verify(row);}
  async *compressedChunks(id:string,known?:LogArchiveRecord):AsyncGenerator<Buffer>{const row=known??await this.catalog.get(id);if(!row||row.id!==id)throw new Error('archive_not_found');yield* this.catalog.chunks(row);}
  async hotArchivePage(minDay:string,afterId:string):Promise<LogArchiveRecord[]>{
    if(!this.backfillCatalog||Date.now()-this.backfillCatalog.at>=30_000){
      const snap=await this.catalog.scan();
      // Report incomplete catalog to the hot index rather than claiming a complete archive sweep.
      if(snap.invalid)throw new Error('archive_catalog_partial');
      this.backfillCatalog={at:Date.now(),rows:snap.rows};
    }
    return this.backfillCatalog.rows.filter(r=>r.dateUtc>=minDay&&r.id>afterId).sort((a,b)=>a.id.localeCompare(b.id)).slice(0,16);
  }
  async getArchive(id:string):Promise<LogArchiveRecord|null>{return this.catalog.get(id);}
  async listArchives(dateUtc?:string):Promise<Array<Pick<LogArchiveRecord,'id'|'dateUtc'|'instanceId'|'entryCount'|'compressedBytes'|'completedAt'>>> {
    return (await this.catalog.scan()).rows.filter(r=>!dateUtc||r.dateUtc===dateUtc).sort((a,b)=>b.dateUtc.localeCompare(a.dateUtc)||b.completedAt.localeCompare(a.completedAt)).slice(0,150)
      .map(({id,dateUtc,instanceId,entryCount,compressedBytes,completedAt})=>({id,dateUtc,instanceId,entryCount,compressedBytes,completedAt}));
  }
  /** Historical view uses the same filesystem archive format as new writes. */
  async searchHistory(day:string,limit=200,sessionId?:string,incidentId?:string):Promise<unknown[]>{
    const rows=(await this.catalog.scan()).rows.filter(r=>r.dateUtc===day).sort((a,b)=>a.createdAt.localeCompare(b.createdAt)).slice(0,50);
    const result:unknown[]=[];
    for(const row of rows){
      if(!await this.catalog.verify(row))throw new Error('cold_archive_verification_failed');
      const source=Readable.from(this.catalog.chunks(row)),unzip=createGunzip();source.on('error',e=>unzip.destroy(e));source.pipe(unzip);
      let carry:Buffer=Buffer.alloc(0),discard=false;
      try{for await(const part of unzip){const data=Buffer.concat([carry,Buffer.from(part)]),frame=frameLogChunk(data,discard);carry=Buffer.from(data.subarray(frame.consumed));discard=frame.discarding;
        for(const line of frame.lines){let e:{sessionId?:unknown;incidentId?:unknown};try{e=JSON.parse(line);}catch{continue;}if(!e||typeof e!=='object')continue;if(sessionId&&e.sessionId!==sessionId||incidentId&&e.incidentId!==incidentId)continue;result.push(e);if(result.length>=limit)return result;}
      }}finally{source.destroy();unzip.destroy();}
    }
    return result;
  }
  async cleanupRetention():Promise<number>{
    let date=new Date(Date.now()-getRetentionDays()*86400000).toISOString().slice(0,10);
    if(getHotLogSettings().enabled&&hotSourceCutoffDay()<date)date=hotSourceCutoffDay();
    const rows=(await this.catalog.scan()).rows.filter(r=>r.dateUtc<date).sort((a,b)=>a.id.localeCompare(b.id));
    const index=rows.findIndex(r=>r.id>this.cleanupCursor);const ordered=index<0?rows:[...rows.slice(index),...rows.slice(0,index)];let removed=0;
    for(const row of ordered.slice(0,100)){
      if(this.stopped)break;this.cleanupCursor=row.id;
      try{await fs.lstat(path.join(applicationLogWriter.directory,row.segmentKey));continue;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')continue;}
      try{await this.catalog.remove(row);this.backfillCatalog=undefined;removed++;}catch{emergencyLog('expired_cold_file_cleanup_failed');}
    }
    return removed;
  }

  private async recoverSegments():Promise<void> {
    const directory=applicationLogWriter.directory;
    const names=(await fs.readdir(directory).catch(()=>[] as string[])).filter(n=>isOpenLogFile(n)||isQuarantinedLogFile(n)).sort();
    const start=names.findIndex(n=>n>this.recoveryCursor);
    const ordered=start<0?names:[...names.slice(start),...names.slice(0,start)];
    for(const name of ordered.slice(0,this.settings.maintenanceLimit)) {
      if(this.stopped) break;
      this.recoveryCursor=name;
      try {
        if(isOpenLogFile(name)) { await quarantineOpen(directory,name); continue; }
        const source=path.join(directory,name);
        const existing=await readRecoveryManifest(source);
        if(!existing) {
          const sample=await sampleDisk(directory), stat=await fs.lstat(source);
          // Salvage duplicates at most the original byte count. Preserve raw evidence if no capacity.
          if(!admission(sample,stat.size,'error',this.settings)) continue;
          await recoverQuarantine(directory,name); this.recoveredSegments++;
        } else if(this.settings.discardRecoveredQuarantine && existing.recoveredFile &&
          name.slice(0,10)<hotSourceCutoffDay() && Date.parse(existing.recoveredAt)<Date.now()-this.settings.quarantineRetentionDays*86400000) {
          const row=(await this.catalog.scan()).rows.find(r=>r.segmentKey===existing.recoveredFile);
          if(row&&row.sha256===existing.recoveredSha&&await this.catalog.verify(row)) {
            const raw=await inspectSegment(source,name.slice(0,10));
            if(raw.sha===existing.sourceSha) { await fs.unlink(source); emergencyLog('verified_recovered_quarantine_expired'); }
          }
        }
      } catch(e) { if((e as NodeJS.ErrnoException).code!=='ENOENT') { this.recoveryFailures++; emergencyLog('log_segment_recovery_failed'); } }
    }
  }

  private async checkStoragePressure(): Promise<void> {
    try {
      const sample=await sampleDisk(applicationLogWriter.directory);
      const coldBytes=await coldUsage(archiveDirectory(applicationLogWriter.directory));
      this.storageStatus={...sample,coldBytes,spoolMaxBytes:this.settings.spoolMaxBytes,archiveMaxBytes:this.settings.archiveMaxBytes,
        minFreeBytes:this.settings.minFreeBytes,quarantineMaxBytes:this.settings.quarantineMaxBytes,
        pressure:!admission(sample,1,'info',this.settings),quarantineOverBudget:sample.quarantineBytes>this.settings.quarantineMaxBytes,
        recoveredSegments:this.recoveredSegments,recoveryFailures:this.recoveryFailures,retrySegments:this.retryAfter.size,
        archiveDestination:'filesystem',invalidManifests:this.catalogInvalid};
      if(this.storageStatus.pressure) emergencyLog('log_spool_capacity_pressure');
      if(this.storageStatus.quarantineOverBudget) emergencyLog('log_quarantine_capacity_pressure');
    } catch { this.storageStatus={scanFailed:true}; }
  }

  async status(): Promise<ArchiveStatus> {
    const {directory:_directory,...writer}=applicationLogWriter.getStatus();
    let pendingDates:string[]=[],backlogBytes=writer.backlogBytes,retainedSourceFiles=0,retainedSourceBytes=0,available=false,classified=false,latest=this.lastArchiveAt,invalid=0;
    try{
      const files=await this.pendingFiles(),snap=await this.catalog.scan();invalid=snap.invalid;available=invalid===0;
      const committed=new Set(snap.rows.map(r=>r.segmentKey)),pending:string[]=[];let bytes=0;
      for(const name of files){const st=await fs.lstat(path.join(applicationLogWriter.directory,name)).catch(()=>null);if(!st?.isFile())continue;
        if(committed.has(name)){retainedSourceFiles++;retainedSourceBytes+=st.size;}else{pending.push(name);bytes+=st.size;}}
      pendingDates=[...new Set(pending.map(n=>n.slice(0,10)))];backlogBytes=bytes;classified=available;
      for(const r of snap.rows)if(!latest||r.completedAt>latest)latest=r.completedAt;
    }catch{/* conservative writer backlog */}
    return {retentionDays:getRetentionDays(),archiveLevel:getStorageLevel(),consoleLevel:LoggerService.getLogLevel(),pendingDates,backlogBytes,writerFailed:writer.writerFailed,droppedEvents:writer.dropped,writer,
      archiveCatalogAvailable:available,databaseAvailable:available,lastArchiveAt:latest,lastCleanupAt:this.lastCleanupAt,nextCleanupUtc:new Date(new Date().setUTCHours(24,0,0,0)).toISOString(),
      failureReason:invalid?'archive_catalog_partial':!available?'archive_catalog_unavailable':this.failureReason?sanitizeLogText(this.failureReason):null,
      storage:{...this.storageStatus,archiveDestination:'filesystem',invalidManifests:invalid,retainedSourceFiles,retainedSourceBytes,backlogClassificationAvailable:classified}};
  }
}
