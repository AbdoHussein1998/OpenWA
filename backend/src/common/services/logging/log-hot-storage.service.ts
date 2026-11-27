import type { AdminLogEvent, LogStatistics, LiveBatch } from './log-admin-query';
import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { Worker } from 'node:worker_threads';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { LogArchiveService } from './log-archive.service';
import { applicationLogWriter, emergencyLog } from './log-writer';
import { getHotLogSettings, getIncidentLogSettings } from './logging-settings';
import { frameLogChunk, type HotLogStorage } from './log-hot-storage';
import type { HotWorkerCommand } from './log-hot-storage.worker';
import type { HotQuery } from './log-hot-query';
import type { IncidentQuery } from './log-incident-query';
import type { LogIncidentService } from './log-incident.service';
import type { LogArchiveRecord } from './log-archive-catalog';

type WorkerStatus = ReturnType<HotLogStorage['status']> & {capacityBlocked?:boolean;logicalBytes?:number;maxLogicalBytes?:number;incidents?:ReturnType<LogIncidentService['status']>&{projectionFailed:boolean}};
type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
@Injectable()
export class LogHotStorageService implements OnModuleInit, OnModuleDestroy {
  readonly settings = getHotLogSettings();
  readonly incidentSettings = getIncidentLogSettings();
  private worker?: Worker;
  private termination?: Promise<number>;
  private pending = new Map<number, Pending>();
  private sequence = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private busy = false;
  private archiveBusy = false;
  private archiveAfter = '';
  private archiveDay = '';
  private archiveSweepAt: string | null = null;
  private archiveFailure = false;
  private archiveRetryAt = 0;
  private readonly archiveFailures = new Map<string, {day:string; retryAt:number; failures:number}>();
  private lastStatus?: WorkerStatus;
  private failed = false;
  private archiveInput?: Readable;
  constructor(private readonly archives: LogArchiveService) {}

  onModuleInit(): void { if (this.settings.enabled) this.schedule(0); }
  private schedule(delay: number): void {
    if (this.stopped) return;
    this.timer=setTimeout(()=> { void this.tick(); },delay); this.timer.unref();
  }
  private failWorker(worker: Worker): void {
    if (this.worker !== worker) return;
    if (!this.failed && !this.stopped) emergencyLog('hot_log_worker_unavailable');
    this.worker=undefined; this.lastStatus=undefined; this.failed=true;
    this.archiveSweepAt=null; this.archiveAfter='';
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('hot_log_worker_unavailable')); }
    this.pending.clear();
    this.termination=worker.terminate();
    void this.termination.catch(()=>undefined).finally(()=>{ this.termination=undefined; });
  }
  private getWorker(): Worker {
    if (this.stopped || !this.settings.enabled || this.termination) throw new Error('hot_log_storage_unavailable');
    if (this.worker) return this.worker;
    const filename=resolve(process.env.LOG_HOT_STORAGE_DIR || join(applicationLogWriter.directory,'hot'),'application-logs.sqlite');
    const worker=new Worker(join(__dirname,'log-hot-storage.worker.js'),{workerData:{filename,settings:this.settings},resourceLimits:{maxOldGenerationSizeMb:128}});
    this.worker=worker;
    worker.on('message', (reply: {id:number;ok:boolean;result:unknown})=>{
      if (this.worker!==worker) return;
      const pending=this.pending.get(reply.id); if (!pending) return;
      this.pending.delete(reply.id); clearTimeout(pending.timer);
      if (reply.ok) pending.resolve(reply.result); else pending.reject(new Error('hot_log_operation_failed'));
    });
    worker.on('error',()=>this.failWorker(worker)); worker.on('exit',()=>this.failWorker(worker));
    return worker;
  }
  private async call<T>(command: HotWorkerCommand): Promise<T> {
    // Bound the worker's message backlog, even if many administrators query simultaneously.
    if (this.pending.size>=8) throw new Error('hot_log_worker_busy');
    const worker=this.getWorker(), id=++this.sequence;
    return new Promise<T>((resolve,reject)=>{
      const timer=setTimeout(()=>{ this.failWorker(worker); },this.settings.queryTimeoutMs);
      this.pending.set(id,{resolve:value=>resolve(value as T),reject,timer});
      try { worker.postMessage({id,command}); }
      catch { this.failWorker(worker); }
    });
  }
  private async tick(): Promise<void> {
    if (this.stopped || this.busy) return;
    this.busy=true;
    try {
      await this.call({kind:'scan',directory:applicationLogWriter.directory});
      if(this.incidentSettings.enabled) await this.call({kind:'incidentProject'});
      await this.call({kind:'prune'});
      this.lastStatus=await this.call<WorkerStatus>({kind:'status'});
      this.failed=false;
      // Archive backfill runs separately; decompression/DB reads must not delay live spool scanning.
      if (!this.lastStatus.capacityBlocked && !this.archiveBusy && Date.now()>=this.archiveRetryAt) void this.backfillStep();
    } catch {
      if (!this.failed) emergencyLog('hot_log_index_unavailable');
      this.failed=true;
    } finally { this.busy=false; this.schedule(this.failed ? Math.max(5000,this.settings.intervalMs) : this.settings.intervalMs); }
  }
  private async backfillStep(): Promise<void> {
    this.archiveBusy=true;
    try {
      const day=new Date(Date.now()-this.settings.retentionHours*3_600_000-300_000).toISOString().slice(0,10);
      if (day!==this.archiveDay) { this.archiveDay=day; this.archiveAfter=''; this.archiveSweepAt=null; for(const [id,f] of this.archiveFailures) if(f.day<day) this.archiveFailures.delete(id); }
      const rows=await this.archives.hotArchivePage(day,this.archiveAfter);
      if (!rows.length) { this.archiveAfter=''; this.archiveSweepAt=new Date().toISOString(); this.archiveFailure=this.archiveFailures.size>0; return; }
      for (const row of rows) {
        if (this.stopped) return;
        const failure=this.archiveFailures.get(row.id);
        if(failure&&failure.retryAt>Date.now()) { this.archiveAfter=row.id; continue; }
        try {
          if (!(await this.call<boolean>({kind:'archiveDone',archiveId:row.id}))) {
            this.archiveSweepAt=null;
            await this.importArchive(row);
            this.archiveFailures.delete(row.id);
            this.archiveAfter=row.id;
            return; // At most one newly indexed archive per step.
          }
          this.archiveFailures.delete(row.id);
        } catch {
          const failures=(failure?.failures??0)+1;
          this.archiveFailures.set(row.id,{day:row.dateUtc,failures,retryAt:Date.now()+Math.min(3600000,5000*2**Math.min(failures-1,10))});
          this.archiveFailure=true; this.archiveSweepAt=null;
          emergencyLog('hot_log_archive_backfill_segment_failed');
          // Yield to live scans and advance past the failed archive. Retry independently next sweep.
          this.archiveAfter=row.id; return;
        }
        this.archiveAfter=row.id;
      }
    } catch {
      if (!this.archiveFailure) emergencyLog('hot_log_archive_backfill_failed');
      this.archiveFailure=true; this.archiveSweepAt=null;
      this.archiveRetryAt=Date.now()+Math.max(5000,this.settings.intervalMs);
      // Catalog/worker failure retries the page; individual corrupt archives are tracked separately.
    } finally { this.archiveBusy=false; }
  }
  private async importArchive(row: LogArchiveRecord): Promise<void> {
    const worker=this.worker;
    if (!worker || !(await this.archives.verifyHotArchive(row)) || this.worker!==worker || this.stopped) throw new Error('archive_verification_failed');
    const source=Readable.from(this.archives.compressedChunks(row.id));
    const gunzip=createGunzip();
    // pipe alone does not propagate source errors to the destination.
    source.on('error',error=>gunzip.destroy(error)); source.pipe(gunzip);
    this.archiveInput=gunzip;
    let carry: Buffer=Buffer.alloc(0);
    let discarding=false, invalid=0, bytes=0, lineCount=0;
    const hash=createHash('sha256');
    try {
      for await (const chunk of gunzip) {
        if (this.stopped || this.worker!==worker) throw new Error('hot_log_shutdown_or_worker_restarted');
        const buf=Buffer.from(chunk); bytes+=buf.length; hash.update(buf);
        if (bytes>row.uncompressedBytes) throw new Error('archive_size_mismatch');
        for (const byte of buf) if (byte===10) lineCount++;
        const data=Buffer.concat([carry,buf]);
        const frame=frameLogChunk(data,discarding);
        carry=Buffer.from(data.subarray(frame.consumed)); discarding=frame.discarding; invalid+=frame.invalid;
        // Gunzip emits bounded chunks; keep RPC payloads bounded by both source chunks and record count.
        for (let i=0;i<frame.lines.length;i+=this.settings.batchSize) {
          invalid+=await this.call<number>({kind:'archiveBatch',day:row.dateUtc,lines:frame.lines.slice(i,i+this.settings.batchSize)});
        }
      }
      if (carry.length || discarding || bytes!==row.uncompressedBytes || lineCount!==row.entryCount || hash.digest('hex')!==row.sha256) throw new Error('archive_verification_failed');
      if (this.worker!==worker) throw new Error('hot_log_worker_restarted');
      await this.call({kind:'finishArchive',archiveId:row.id,day:row.dateUtc,invalid});
    } finally { this.archiveInput=undefined; source.destroy(); gunzip.destroy(); }
  }
  status() {
    const writer=applicationLogWriter.getStatus();
    const issues: string[]=[];
    if (!this.settings.enabled) issues.push('disabled');
    if (this.failed || !this.lastStatus) issues.push('index_unavailable_or_initializing');
    const age=this.lastStatus?.scannedAt ? Math.max(0,Date.now()-Date.parse(this.lastStatus.scannedAt)) : null;
    if (age===null || age>Math.max(5000,this.settings.intervalMs*3)) issues.push('scan_stale');
    if (this.lastStatus?.scanFailed || this.lastStatus?.failedFiles) issues.push('source_scan_failed');
    if (this.lastStatus?.capacityBlocked) issues.push('hot_storage_capacity_pressure');
    if (this.lastStatus?.pendingFiles) issues.push('source_backlog');
    if (this.lastStatus?.quarantineFiles || writer.uncertainSegments) issues.push('uncertain_segments');
    if (this.lastStatus?.invalidRecords) issues.push('invalid_records');
    if (!this.archiveSweepAt || this.archiveFailure || this.archiveFailures.size) issues.push('archive_backfill_pending_or_failed');
    if (writer.dropped || writer.writerFailed || writer.scanFailed || writer.emergencyFailures) issues.push('writer_loss_or_failure');
    if (writer.queuedEvents) issues.push('writer_queue_pending');
    return {enabled:this.settings.enabled,retentionHours:this.settings.retentionHours,available:this.settings.enabled&&!this.failed&&!!this.lastStatus,
      completeness:issues.length ? 'partial' : 'best_effort',issues,scanAgeMs:age,archiveSweepAt:this.archiveSweepAt,failedArchives:this.archiveFailures.size,
      ...(this.lastStatus ?? {})};
  }
  async search(query: HotQuery) {
    if (!this.settings.enabled || this.failed || !this.lastStatus) throw new Error('hot_log_index_unavailable');
    const result=await this.call<ReturnType<HotLogStorage['query']>>({kind:'query',query});
    return {...result,coverage:this.status()};
  }
  private assertReadable():void {
    if(!this.settings.enabled||this.failed||!this.lastStatus||!this.worker||this.stopped)throw Error('hot_log_index_unavailable');
  }
  async eventDetail(eventId:string):Promise<AdminLogEvent|null>{
    this.assertReadable(); return this.call<AdminLogEvent|null>({kind:'eventDetail',eventId});
  }
  async statistics(from:number,to:number){
    this.assertReadable(); const result=await this.call<LogStatistics>({kind:'statistics',from,to});return {...result,coverage:this.status()};
  }
  /** A stream cannot silently continue across worker replacement. */
  async openLiveFeed(){
    this.assertReadable(); const owner=this.worker;
    const read=async(after:number|null):Promise<LiveBatch>=>{
      this.assertReadable(); if(this.worker!==owner)throw Error('live_feed_worker_replaced');
      const batch=await this.call<LiveBatch>({kind:'liveBatch',after});
      if(this.worker!==owner)throw Error('live_feed_worker_replaced');return batch;
    };
    return {initial:await read(null),read};
  }
  private incidentCoverage() {
    const hot=this.status(); const projection=this.lastStatus?.incidents;
    const issues=[...hot.issues];
    if(!projection||projection.projectionFailed)issues.push('incident_projection_unavailable_or_failed');
    if(projection?.projectionPending)issues.push('incident_projection_pending');
    if(projection?.lostRows)issues.push('incident_source_rows_expired_before_projection');
    if(projection?.overflowScopes)issues.push('incident_scope_evidence_capped');
    return {completeness:issues.length?'partial':'best_effort',issues,projection,hotRetentionHours:this.settings.retentionHours};
  }
  async listIncidents(query:IncidentQuery) {
    if(!this.incidentSettings.enabled||!this.settings.enabled||this.failed||!this.lastStatus)throw Error('incidents_unavailable');
    const result=await this.call<ReturnType<LogIncidentService['list']>>({kind:'incidentList',query});return {...result,coverage:this.incidentCoverage()};
  }
  async getIncident(incidentId:string,limit:number) {
    if(!this.incidentSettings.enabled||!this.settings.enabled||this.failed||!this.lastStatus)throw Error('incidents_unavailable');
    const result=await this.call<ReturnType<LogIncidentService['detail']>>({kind:'incidentDetail',incidentId,limit});return result?{...result,coverage:this.incidentCoverage()}:null;
  }
  async onModuleDestroy(): Promise<void> {
    this.stopped=true; if (this.timer) clearTimeout(this.timer); this.archiveInput?.destroy();
    if (this.worker) this.failWorker(this.worker);
    // Hot index is rebuildable. Do not delay existing writer shutdown on a blocked native call.
    if (this.termination) await Promise.race([this.termination.catch(()=>undefined),new Promise<void>(resolve=>{ const t=setTimeout(resolve,1000); t.unref(); })]);
  }
}
