import { createHash, randomUUID } from 'node:crypto';
import { promises as fs, createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { coldFilename, coldUsage, readColdChunks, verifyCold } from './log-filesystem-archive';
import { isSealedLogFile } from './log-segment.manager';
import type { LogArchiveSettings } from './logging-settings';

/** Immutable filesystem catalog; no dependency on the application database. */
export interface LogArchiveRecord {
  id: string; segmentKey: string; dateUtc: string; instanceId: string;
  archiveVersion: 2; status: 'complete'; sha256: string;
  entryCount: number; uncompressedBytes: number; compressedBytes: number; chunkCount: number;
  firstEventAt: string|null; lastEventAt: string|null; completedAt: string; createdAt: string;
}
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA=/^[0-9a-f]{64}$/;
const CHUNK=256*1024;
const integer=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0;
const date=(v:unknown):v is string=>typeof v==='string'&&Number.isFinite(Date.parse(v));
export function segmentArchiveId(key:string):string {
  const hash=createHash('sha256').update('log-archive-v2\0'+key).digest('hex');
  return `${hash.slice(0,8)}-${hash.slice(8,12)}-${hash.slice(12,16)}-${hash.slice(16,20)}-${hash.slice(20,32)}`;
}
export function validateArchiveRecord(r:LogArchiveRecord):void {
  if(!r||!UUID.test(r.id)||!SHA.test(r.sha256)||!isSealedLogFile(r.segmentKey)||r.dateUtc!==r.segmentKey.slice(0,10)||r.instanceId!==r.segmentKey.split('.')[1]||
    !/^\d{4}-\d{2}-\d{2}$/.test(r.dateUtc)||!date(r.dateUtc)||r.archiveVersion!==2||r.status!=='complete'||
    ![r.entryCount,r.uncompressedBytes,r.compressedBytes,r.chunkCount].every(integer)||r.compressedBytes===0||r.chunkCount!==Math.ceil(r.compressedBytes/CHUNK)||
    !date(r.completedAt)||!date(r.createdAt)||(r.firstEventAt!==null&&!date(r.firstEventAt))||(r.lastEventAt!==null&&!date(r.lastEventAt))) throw new Error('invalid_archive_manifest');
}
async function syncDir(dir:string):Promise<void>{if(process.platform!=='win32'){const h=await fs.open(dir,'r');try{await h.sync();}finally{await h.close();}}}
function same(a:LogArchiveRecord,b:LogArchiveRecord):boolean{return a.id===b.id&&a.segmentKey===b.segmentKey&&a.sha256===b.sha256&&a.uncompressedBytes===b.uncompressedBytes&&a.entryCount===b.entryCount&&a.compressedBytes===b.compressedBytes;}
export class LogArchiveCatalog {
  constructor(readonly directory:string){}
  manifest(id:string):string {if(!UUID.test(id))throw new Error('invalid_archive_id');return join(this.directory,id+'.archive.json');}
  async get(id:string):Promise<LogArchiveRecord|null>{
    try{const p=this.manifest(id),st=await fs.lstat(p);if(!st.isFile()||st.size>8192)throw new Error('unsafe_archive_manifest');
      const r=JSON.parse(await fs.readFile(p,'utf8')) as LogArchiveRecord;validateArchiveRecord(r);if(r.id!==id)throw new Error('archive_identity_mismatch');return r;
    }catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw e;}
  }
  async scan():Promise<{rows:LogArchiveRecord[];invalid:number}>{
    const rows:LogArchiveRecord[]=[];let invalid=0;
    let dir;try{dir=await fs.opendir(this.directory);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return {rows,invalid};throw e;}
    for await(const f of dir){if(!f.name.endsWith('.archive.json'))continue;try{if(!f.isFile())throw new Error('unsafe_archive_manifest');const row=await this.get(f.name.slice(0,-13));if(row)rows.push(row);}catch{invalid++;}}
    // Duplicate segment identities are ambiguous evidence. Never choose one arbitrarily.
    const counts=new Map<string,number>();for(const row of rows)counts.set(row.segmentKey,(counts.get(row.segmentKey)??0)+1);
    const unique=rows.filter(row=>counts.get(row.segmentKey)===1);
    return {rows:unique,invalid:invalid+rows.length-unique.length};
  }
  async verify(row:LogArchiveRecord):Promise<boolean>{validateArchiveRecord(row);const p=coldFilename(this.directory,row.id,row.sha256);const st=await fs.lstat(p);return st.isFile()&&st.size===row.compressedBytes&&await verifyCold(p,{sha:row.sha256,bytes:row.uncompressedBytes,count:row.entryCount});}
  async *chunks(row:LogArchiveRecord):AsyncGenerator<Buffer>{validateArchiveRecord(row);yield* readColdChunks(coldFilename(this.directory,row.id,row.sha256));}
  async publish(row:LogArchiveRecord):Promise<LogArchiveRecord>{
    validateArchiveRecord(row);if(!await this.verify(row))throw new Error('archive_verification_failed');
    const target=this.manifest(row.id),temp=target+'.'+randomUUID()+'.partial';
    try{const h=await fs.open(temp,'wx',0o600);try{await h.writeFile(JSON.stringify(row));await h.sync();}finally{await h.close();}
      try{await fs.link(temp,target);}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
      await syncDir(this.directory);const committed=await this.get(row.id);if(!committed||!same(committed,row)||!await this.verify(committed))throw new Error('archive_commit_conflict');return committed;
    }finally{await fs.unlink(temp).catch(()=>undefined);}
  }
  /** Offline migration copies exact compressed bytes, not a rewritten historical event stream. */
  async importCompressed(row:LogArchiveRecord,source:()=>AsyncIterable<Buffer>,settings:LogArchiveSettings):Promise<LogArchiveRecord>{
    validateArchiveRecord(row);await fs.mkdir(this.directory,{recursive:true,mode:0o700});
    const dest=coldFilename(this.directory,row.id,row.sha256);
    try{if(await this.verify(row))return this.publish(row);throw new Error('existing_cold_archive_invalid');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
    if(await coldUsage(this.directory)+row.compressedBytes>settings.archiveMaxBytes)throw new Error('cold_archive_capacity_exceeded');
    const disk=await fs.statfs(this.directory).catch(()=>null);if(disk&&disk.bavail*disk.bsize-row.compressedBytes<settings.minFreeBytes)throw new Error('cold_archive_disk_pressure');
    const temp=dest+'.'+randomUUID()+'.partial';let bytes=0;
    async function* bounded(){for await(const b of source()){bytes+=b.length;if(bytes>row.compressedBytes)throw new Error('archive_compressed_size_mismatch');yield b;}if(bytes!==row.compressedBytes)throw new Error('archive_compressed_size_mismatch');}
    try{await pipeline(Readable.from(bounded()),createWriteStream(temp,{flags:'wx',mode:0o600}));const h=await fs.open(temp,'r+');try{await h.sync();}finally{await h.close();}
      if(!await verifyCold(temp,{sha:row.sha256,bytes:row.uncompressedBytes,count:row.entryCount}))throw new Error('archive_verification_failed');
      try{await fs.link(temp,dest);}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
      await syncDir(this.directory);return await this.publish(row);
    }finally{await fs.unlink(temp).catch(()=>undefined);}
  }
  /** Delete only after verified retention eligibility; manifest first, orphan gzip is safe on crash. */
  async remove(row:LogArchiveRecord):Promise<void>{if(!await this.verify(row))throw new Error('archive_retention_verification_failed');await fs.unlink(this.manifest(row.id));await syncDir(this.directory);await fs.unlink(coldFilename(this.directory,row.id,row.sha256));}
}
