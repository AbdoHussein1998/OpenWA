import type { AdminLogEvent, LogStatistics, LiveBatch } from './log-admin-query';
import { closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync, constants } from 'node:fs';
import { join } from 'node:path';
import { HOT_FILTER_COLUMNS, HOT_SCHEMA } from './log-hot-storage.schema';
import { encodeHotCursor, type HotQuery } from './log-hot-query';
import { LOG_LEVEL_ORDER } from './log-entry.interface';
import { isOpenLogFile, isQuarantinedLogFile, isSealedLogFile } from './log-segment.manager';
import { getIncidentLogSettings, type HotLogSettings, type IncidentLogSettings } from './logging-settings';
import { LogIncidentService } from './log-incident.service';

type SqlValue = string | number | null;
export interface HotStatement { run(...args: SqlValue[]): unknown; get(...args: SqlValue[]): unknown; all(...args: SqlValue[]): unknown[] }
export interface HotDatabase { exec(sql: string): unknown; prepare(sql: string): HotStatement; close(): void }
type Checkpoint = { byte_offset: number; discarding: number; invalid_count: number; identity: string; complete: number };
const MAX_LINE = 64 * 1024;
const READ_BYTES = 256 * 1024;
const SCAN_BYTES = 8 * 1024 * 1024;
const text = (v: unknown): string | null => typeof v === 'string' && v.length <= 160 ? v : null;
const key = (v: unknown): string | null => typeof v === 'string' && /^[A-Za-z0-9_.+:-]{1,160}$/.test(v) ? v : null;
const dayAt = (ms: number) => new Date(ms).toISOString().slice(0,10);

/** Only complete newline-terminated records are consumed. Oversized lines are skipped in bounded chunks. */
export function frameLogChunk(data: Buffer, discarding = false, final = false, maxRecords = Infinity) {
  const lines: string[] = []; let pos = 0, invalid = 0, count = 0;
  while (pos < data.length && count < maxRecords) {
    const newline = data.indexOf(10, pos);
    if (newline < 0) {
      if (discarding || data.length - pos > MAX_LINE || final) {
        if (!discarding) invalid++;
        discarding = !final; pos = data.length;
      }
      break;
    }
    if (discarding) discarding = false;
    else if (newline - pos > MAX_LINE || newline === pos) invalid++;
    else lines.push(data.subarray(pos, newline).toString('utf8'));
    pos = newline + 1; count++;
  }
  return { lines, consumed: pos, discarding, invalid };
}

export class HotLogStorage {
  readonly incidents: LogIncidentService;
  private nextFile = '';
  private scanState = { scannedAt: null as string | null, pendingFiles: 0, failedFiles: 0, quarantineFiles: 0, scanFailed: false };
  constructor(private readonly db: HotDatabase, private readonly settings: HotLogSettings, incidentSettings:IncidentLogSettings=getIncidentLogSettings()) {
    db.exec(`PRAGMA busy_timeout=${settings.busyTimeoutMs}; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;`);
    const version = (db.prepare('PRAGMA user_version').get() as {user_version:number}).user_version;
    if (version !== 0 && version !== 1 && version !== 2) throw new Error('unsupported_hot_log_schema');
    db.exec(HOT_SCHEMA); this.incidents=new LogIncidentService(db,incidentSettings); db.exec('PRAGMA user_version=2');
  }
  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { try { this.db.exec('ROLLBACK'); } catch { /* original failure */ } throw error; }
  }
  private checkpoint(source: string): Checkpoint | undefined {
    return this.db.prepare('SELECT * FROM log_ingestion_checkpoints WHERE source_key=?').get(source) as Checkpoint | undefined;
  }
  private insertLines(lines: string[], cutoff: number, day: string): number {
    const insert = this.db.prepare(`INSERT INTO log_events(event_id,ts,boot_id,sequence_no,level,component,event_type,session_id,incident_id,correlation_id,request_id,operation_id,engine_generation_id,connection_attempt_id,browser_instance_id,provider_id,proxy_id,job_id,installation_id,error_code,status,record) VALUES (${Array(22).fill('?').join(',')}) ON CONFLICT(event_id) DO NOTHING`);
    let invalid = 0;
    for (const line of lines) {
      let e: Record<string, unknown>;
      try { e = JSON.parse(line); } catch { invalid++; continue; }
      if (!e || typeof e !== 'object' || Array.isArray(e)) { invalid++; continue; }
      const eventId = key(e.eventId), ts = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN;
      if (!eventId || !Number.isFinite(ts) || dayAt(ts) !== day || !LOG_LEVEL_ORDER.some(l => l === e.level)) { invalid++; continue; }
      if (ts < cutoff) continue;
      const sequence = typeof e.sequenceNumber === 'number' && Number.isSafeInteger(e.sequenceNumber) && e.sequenceNumber >= 0 ? e.sequenceNumber : 0;
      const error = e.error && typeof e.error === 'object' ? e.error as Record<string,unknown> : {};
      insert.run(eventId, ts, text(e.bootId) ?? '', sequence, e.level as string, text(e.component) ?? text(e.context), text(e.eventType),
        text(e.sessionId), text(e.incidentId), text(e.correlationId), text(e.requestId), text(e.operationId), text(e.engineGenerationId),
        text(e.connectionAttemptId), text(e.browserInstanceId), text(e.browserProviderId), text(e.proxyId), text(e.jobId), text(e.installationId), text(error.code), text(e.status), line);
    }
    return invalid;
  }
  private save(source: string, day: string, cp: Checkpoint) {
    this.db.prepare(`INSERT INTO log_ingestion_checkpoints(source_key,day,byte_offset,discarding,invalid_count,identity,complete) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(source_key) DO UPDATE SET byte_offset=excluded.byte_offset, discarding=excluded.discarding, invalid_count=excluded.invalid_count, identity=excluded.identity, complete=excluded.complete`)
      .run(source, day, cp.byte_offset, cp.discarding, cp.invalid_count, cp.identity, cp.complete);
  }
  private cutoff(now: number) { return now - this.settings.retentionHours * 3_600_000 - 300_000; }
  scan(directory: string, now = Date.now()) {
    const cutoff = this.cutoff(now), day = dayAt(cutoff);
    let names: string[];
    try { names = readdirSync(directory); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') names = [];
      else { this.scanState = {...this.scanState, scanFailed:true}; return this.scanState; }
    }
    const files = names.filter(n => n.slice(0,10) >= day && (isSealedLogFile(n) || isOpenLogFile(n) || isQuarantinedLogFile(n))).sort();
    const start = files.findIndex(n => n > this.nextFile);
    const ordered = start < 0 ? files : [...files.slice(start), ...files.slice(0,start)];
    let remaining = SCAN_BYTES, pendingFiles = 0, failedFiles = 0;
    for (const name of ordered) {
      if (remaining <= 0) { pendingFiles++; continue; }
      this.nextFile = name;
      const source = 'file:' + name.replace(/\.(?:open|quarantine)$/, '');
      const filename = join(directory,name); let fd: number | undefined;
      try {
        const st = lstatSync(filename); if (!st.isFile() || st.isSymbolicLink()) { failedFiles++; continue; }
        fd = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        const stat = fstatSync(fd); if (!stat.isFile() || stat.ino !== st.ino || stat.dev !== st.dev) { failedFiles++; continue; }
        const identity = `${stat.dev}:${stat.ino}`;
        const cp = this.checkpoint(source) ?? {byte_offset:0,discarding:0,invalid_count:0,identity,complete:0};
        if (cp.identity !== identity || stat.size < cp.byte_offset || (cp.complete && stat.size !== cp.byte_offset)) { failedFiles++; continue; }
        const length = Math.min(READ_BYTES, remaining, stat.size - cp.byte_offset);
        if (!length) continue;
        const buf = Buffer.allocUnsafe(length); const bytes = readSync(fd,buf,0,length,cp.byte_offset);
        remaining -= bytes;
        const final = !isOpenLogFile(name) && cp.byte_offset + bytes === stat.size;
        const framed = frameLogChunk(buf.subarray(0,bytes),!!cp.discarding,final,this.settings.batchSize);
        this.transaction(() => {
          const invalid = this.insertLines(framed.lines,cutoff,name.slice(0,10));
          const offset = cp.byte_offset + framed.consumed;
          this.save(source,name.slice(0,10),{byte_offset:offset,discarding:Number(framed.discarding),invalid_count:cp.invalid_count+invalid+framed.invalid,identity,complete:Number(final && offset === stat.size)});
        });
        if (cp.byte_offset + framed.consumed < stat.size) pendingFiles++;
      } catch (e) {
        // A concurrent rename is expected; report a partial scan and revisit on the next pass.
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') pendingFiles++;
        else { failedFiles++; if (String((e as NodeJS.ErrnoException).code ?? '').startsWith('SQLITE')) throw e; }
      } finally { if (fd !== undefined) closeSync(fd); }
    }
    this.scanState = {scannedAt:new Date().toISOString(),pendingFiles,failedFiles,quarantineFiles:files.filter(isQuarantinedLogFile).length,scanFailed:false};
    return this.scanState;
  }
  archiveDone(id: string): boolean { return this.checkpoint('archive:'+id)?.complete === 1; }
  archiveBatch(day: string, lines: string[], now = Date.now()): number {
    return this.transaction(() => this.insertLines(lines,this.cutoff(now),day));
  }
  finishArchive(id: string, day: string, invalid: number): void {
    this.transaction(() => this.save('archive:'+id,day,{byte_offset:0,discarding:0,invalid_count:invalid,identity:'verified',complete:1}));
  }
  prune(now = Date.now()) {
    // Bounded deletes keep the write lock short. Expired rows are excluded by query ranges immediately.
    this.transaction(() => {
      this.incidents.notePrunedRows(this.cutoff(now));
      this.db.prepare('DELETE FROM log_events WHERE row_id IN (SELECT row_id FROM log_events WHERE ts < ? ORDER BY row_id LIMIT 5000)').run(this.cutoff(now));
      this.db.prepare('DELETE FROM log_ingestion_checkpoints WHERE source_key IN (SELECT source_key FROM log_ingestion_checkpoints WHERE day < ? LIMIT 1000)').run(dayAt(this.cutoff(now)));
    });
  }
  query(q: HotQuery) {
    const snapshot = q.cursor?.snapshot ?? (this.db.prepare('SELECT coalesce(max(row_id),0) AS n FROM log_events').get() as {n:number}).n;
    const args: SqlValue[] = [q.from,q.to,snapshot];
    const where = ['ts >= ?', 'ts < ?', 'row_id <= ?'];
    for (const [field,value] of Object.entries(q.filters)) {
      const column = HOT_FILTER_COLUMNS[field as keyof typeof HOT_FILTER_COLUMNS];
      if (!column) throw new Error('invalid_filter');
      if(field==='incidentId'){where.push('(incident_id = ? OR event_id IN (SELECT event_id FROM log_incident_links WHERE incident_id=?))');args.push(value,value);}
      else {where.push(`${column} = ?`); args.push(value);}
    }
    if (q.cursor) { where.push('(ts,boot_id,sequence_no,event_id) < (?,?,?,?)'); args.push(...q.cursor.last); }
    // Bound fetched payload as well as returned payload. Max source line is 64 KiB.
    const fetchLimit = Math.min(q.limit, 64);
    const rows = this.db.prepare(`SELECT ts,boot_id,sequence_no,event_id,record FROM log_events WHERE ${where.join(' AND ')} ORDER BY ts DESC,boot_id DESC,sequence_no DESC,event_id DESC LIMIT ?`).all(...args,fetchLimit+1) as {ts:number;boot_id:string;sequence_no:number;event_id:string;record:string}[];
    const selected = rows.slice(0,fetchLimit); const last = selected[selected.length-1];
    const links=this.db.prepare('SELECT incident_id FROM log_incident_links WHERE event_id=? ORDER BY incident_id LIMIT 8');
    return { events:selected.map(r=>{const e=JSON.parse(r.record);const ids=(links.all(r.event_id) as {incident_id:string}[]).map(x=>x.incident_id);return ids.length?{...e,incidentId:e.incidentId??(q.filters.incidentId&&ids.includes(q.filters.incidentId)?q.filters.incidentId:ids[0]),incidentIds:ids}:e;}), nextCursor:rows.length > fetchLimit && last ? encodeHotCursor({from:q.from,to:q.to,snapshot,hash:q.hash,last:[last.ts,last.boot_id,last.sequence_no,last.event_id]}) : null,
      from:new Date(q.from).toISOString(),to:new Date(q.to).toISOString(),snapshot,limitApplied:fetchLimit };
  }
  /** Exact lookup inside the logical hot window; do not expose expired grace-period rows. */
  eventDetail(id:string, now=Date.now()):AdminLogEvent|null {
    const row=this.db.prepare('SELECT record FROM log_events WHERE event_id=? AND ts>=? AND ts<?').get(id,now-this.settings.retentionHours*3600000,now) as {record:string}|undefined;
    if(!row)return null;
    const event=JSON.parse(row.record) as AdminLogEvent;
    const ids=(this.db.prepare('SELECT incident_id FROM log_incident_links WHERE event_id=? ORDER BY incident_id LIMIT 8').all(id) as {incident_id:string}[]).map(x=>x.incident_id);
    return ids.length?{...event,incidentId:event.incidentId??ids[0],incidentIds:ids}:event;
  }
  /** Bounded newest-event sample, not an unbounded COUNT/GROUP BY over a busy index. */
  statistics(from:number,to:number):LogStatistics {
    const rows=this.db.prepare('SELECT ts,level FROM log_events WHERE ts>=? AND ts<? ORDER BY ts DESC,boot_id DESC,sequence_no DESC,event_id DESC LIMIT 10001').all(from,to) as {ts:number;level:string}[];
    const byLevel:Record<string,number>=Object.fromEntries(LOG_LEVEL_ORDER.map(l=>[l,0]));
    const bins=new Map<string,number>();
    for(const r of rows.slice(0,10000)) {
      if(Object.prototype.hasOwnProperty.call(byLevel,r.level))byLevel[r.level]++;
      const hour=new Date(Math.floor(r.ts/3600000)*3600000).toISOString(); bins.set(hour,(bins.get(hour)??0)+1);
    }
    return {from:new Date(from).toISOString(),to:new Date(to).toISOString(),countedEvents:Math.min(rows.length,10000),truncated:rows.length>10000,byLevel,hourly:[...bins].sort(([a],[b])=>a.localeCompare(b)).map(([hour,count])=>({hour,count}))};
  }
  liveBatch(after:number|null,now=Date.now()):LiveBatch {
    const high=(this.db.prepare('SELECT coalesce(max(row_id),0) n FROM log_events').get() as {n:number}).n;
    if(after===null)return {cursor:high,events:[],gap:false};
    // Refuse to pretend that a lagging client received everything. Row IDs may have holes from deduplication.
    if(after>high || high-after>4096)return {cursor:high,events:[],gap:true};
    const rows=this.db.prepare('SELECT row_id,ts,record FROM log_events WHERE row_id>? ORDER BY row_id LIMIT 16').all(after) as {row_id:number;ts:number;record:string}[];
    return {cursor:rows[rows.length-1]?.row_id??after,events:rows.filter(r=>r.ts>=now-this.settings.retentionHours*3600000&&r.ts<now).map(r=>JSON.parse(r.record) as AdminLogEvent),gap:false};
  }
  status(now = Date.now()) {
    const invalid = this.db.prepare('SELECT coalesce(sum(invalid_count),0) AS n FROM log_ingestion_checkpoints WHERE day >= ?').get(dayAt(this.cutoff(now))) as {n:number};
    const latest = this.db.prepare('SELECT max(ts) AS ts FROM log_events').get() as {ts:number|null};
    return {...this.scanState,invalidRecords:invalid.n,lastIndexedEventAt:latest.ts===null ? null : new Date(latest.ts).toISOString()};
  }
  logicalBytes(): number {
    const pages=(this.db.prepare('PRAGMA page_count').get() as {page_count:number}).page_count;
    const free=(this.db.prepare('PRAGMA freelist_count').get() as {freelist_count:number}).freelist_count;
    const size=(this.db.prepare('PRAGMA page_size').get() as {page_size:number}).page_size;
    return Math.max(0,pages-free)*size;
  }
  close() { this.db.close(); }
}
