import { createHash, randomUUID } from 'node:crypto';
import { promises as fs, createReadStream, createWriteStream, constants } from 'node:fs';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { createGzip, createGunzip } from 'node:zlib';
import type { LogArchiveSettings } from './logging-settings';
const CHUNK=256*1024;
export function archiveDirectory(spool:string):string { return resolve(process.env.LOG_COLD_ARCHIVE_DIR||join(spool,'cold')); }
export function coldFilename(directory:string,id:string,sha:string):string {
  if(!/^[a-fA-F0-9-]{36}$/.test(id)||!(/^[a-f0-9]{64}$/.test(sha))) throw new Error('invalid_archive_identity');
  return join(directory,`${id}.${sha}.ndjson.gz`);
}
export async function* readColdChunks(filename:string):AsyncGenerator<Buffer> {
  const before=await fs.lstat(filename); if(!before.isFile()) throw new Error('unsafe_cold_file');
  const h=await fs.open(filename,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try {
    const st=await h.stat(); if(!st.isFile()||st.ino!==before.ino||st.dev!==before.dev) throw new Error('cold_source_changed');
    let offset=0;
    while(offset<st.size) {
      const buf=Buffer.allocUnsafe(Math.min(CHUNK,st.size-offset)); let n=0;
      while(n<buf.length) { const r=await h.read(buf,n,buf.length-n,offset+n); if(!r.bytesRead) throw new Error('cold_short_read'); n+=r.bytesRead; }
      offset+=n; yield buf;
    }
    const after=await h.stat(); if(after.size!==st.size||after.mtimeMs!==st.mtimeMs) throw new Error('cold_source_changed');
  } finally { await h.close(); }
}
export async function coldUsage(directory:string):Promise<number> {
  let size=0;
  try { const dir=await fs.opendir(directory); for await(const item of dir) {
    if(item.isFile()&&(/\.ndjson\.gz(?:\.[a-f0-9-]+\.partial)?$/.test(item.name))) {
      try { const st=await fs.lstat(join(directory,item.name)); if(st.isFile()) size+=st.size; }
      catch(e) { if((e as NodeJS.ErrnoException).code!=='ENOENT') throw e; }
    }
  }} catch(e) { if((e as NodeJS.ErrnoException).code!=='ENOENT') throw e; }
  return size;
}
export async function verifyCold(filename:string,expected:{sha:string;bytes:number;count:number}):Promise<boolean> {
  const digest=createHash('sha256'); let bytes=0,count=0;
  const source=Readable.from(readColdChunks(filename)), unzip=createGunzip(); source.on('error',e=>unzip.destroy(e)); source.pipe(unzip);
  try { for await(const chunk of unzip) { const b=Buffer.from(chunk); bytes+=b.length; if(bytes>expected.bytes) return false; digest.update(b); for(const byte of b) if(byte===10) count++; }
    return bytes===expected.bytes&&count===expected.count&&digest.digest('hex')===expected.sha;
  } finally { source.destroy(); unzip.destroy(); }
}
/** Publish without overwriting an existing archive. The filesystem manifest is committed only after verification. */
export async function writeColdArchive(directory:string,id:string,source:string,expected:{sha:string;bytes:number;count:number},settings:LogArchiveSettings) {
  await fs.mkdir(directory,{recursive:true,mode:0o700});
  const final=coldFilename(directory,id,expected.sha);
  try { const st=await fs.lstat(final); if(!st.isFile()||!(await verifyCold(final,expected))) throw new Error('cold_archive_verification_failed'); return {compressedBytes:st.size,chunkCount:Math.ceil(st.size/CHUNK)}; }
  catch(e) { if((e as NodeJS.ErrnoException).code!=='ENOENT') throw e; }
  // Conservative maximum estimate, including deflate overhead. Soft admission, not a filesystem quota.
  const estimate=Math.ceil(expected.bytes*1.01)+65536;
  if(await coldUsage(directory)+estimate>settings.archiveMaxBytes) throw new Error('cold_archive_capacity_exceeded');
  let available:number|null=null; try { const st=await fs.statfs(directory); available=st.bavail*st.bsize; } catch { /* unsupported */ }
  if(available!==null&&available-estimate<settings.minFreeBytes) throw new Error('cold_archive_disk_pressure');
  const temp=final+'.'+randomUUID()+'.partial';
  try {
    await pipeline(createReadStream(source),createGzip(),createWriteStream(temp,{flags:'wx',mode:0o600}));
    const h=await fs.open(temp,'r+'); try { await h.sync(); } finally { await h.close(); }
    if(!(await verifyCold(temp,expected))) throw new Error('cold_archive_verification_failed');
    try { await fs.link(temp,final); } catch(e) { if((e as NodeJS.ErrnoException).code!=='EEXIST') throw e; }
    const st=await fs.lstat(final); if(!st.isFile()||!(await verifyCold(final,expected))) throw new Error('cold_archive_verification_failed');
    // Persist directory entry where supported. Windows does not generally allow opening directories.
    if(process.platform!=='win32') { const dir=await fs.open(directory,'r'); try { await dir.sync(); } finally { await dir.close(); } }
    return {compressedBytes:st.size,chunkCount:Math.ceil(st.size/CHUNK)};
  } finally { await fs.unlink(temp).catch(()=>undefined); }
}
