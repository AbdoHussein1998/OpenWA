import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, statSync, writeFileSync, unlinkSync, promises as fs, constants } from 'node:fs';
import { basename, join } from 'node:path';
import { LOG_LEVEL_ORDER } from './log-entry.interface';
import { isOpenLogFile, isQuarantinedLogFile, isSealedLogFile } from './log-segment.manager';

interface Owner { pid:number; kernelBoot:string; pidNamespace:string }
function localOwner():Owner|null {
  if (process.platform!=='linux') return null;
  try { const ns=statSync('/proc/self/ns/pid'); return {pid:process.pid,kernelBoot:readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim(),pidNamespace:`${ns.dev}:${ns.ino}`}; }
  catch { return null; }
}
/** Record before opening: a crash cannot leave a falsely owned live segment. No guessing on Windows or foreign namespaces. */
export function recordSegmentOwner(open:string):void {
  const owner=localOwner(); if (!owner) return;
  try { writeFileSync(open+'.owner',JSON.stringify(owner),{flag:'wx',mode:0o600}); } catch { /* no proof => offline recovery only */ }
}
export function clearSegmentOwner(open:string):void { try { unlinkSync(open+'.owner'); } catch { /* safe stale marker */ } }
export async function ownerProvenDead(open:string):Promise<boolean> {
  const local=localOwner(); if (!local) return false;
  try {
    const st=await fs.lstat(open+'.owner'); if (!st.isFile()||st.size>1024) return false;
    const owner=JSON.parse(await fs.readFile(open+'.owner','utf8')) as Owner;
    if (owner.kernelBoot!==local.kernelBoot||owner.pidNamespace!==local.pidNamespace||!Number.isSafeInteger(owner.pid)||owner.pid<=0||owner.pid===process.pid) return false;
    try { process.kill(owner.pid,0); return false; } catch(e) { return (e as NodeJS.ErrnoException).code==='ESRCH'; }
  } catch { return false; }
}
export class InvalidLogSegment extends Error { constructor() { super('invalid_log_segment'); } }
const MAX_LINE=64*1024;
function validRecord(line:Buffer,day:string):boolean {
  try {
    const e=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(line));
    return !!e && typeof e==='object' && !Array.isArray(e) && typeof e.timestamp==='string' &&
      Number.isFinite(Date.parse(e.timestamp)) && new Date(e.timestamp).toISOString().slice(0,10)===day &&
      typeof e.eventId==='string' && /^[A-Za-z0-9_.+:-]{1,160}$/.test(e.eventId) && LOG_LEVEL_ORDER.includes(e.level);
  } catch { return false; }
}
/** Bounded complete-line reader. Original byte content is retained, invalid tails never synthesized. */
export async function inspectSegment(filename:string,day:string,onRecord?:(line:Buffer)=>Promise<void>) {
  const st=await fs.lstat(filename); if (!st.isFile()) throw new Error('unsafe_log_segment');
  const handle=await fs.open(filename,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  const hash=createHash('sha256'); let bytes=0,count=0,invalid=0,first:Date|null=null,last:Date|null=null;
  let carry:Buffer=Buffer.alloc(0), discard=false;
  try {
    const opened=await handle.stat(); if (opened.ino!==st.ino||opened.dev!==st.dev) throw new Error('log_source_changed');
    for await (const part of handle.createReadStream({autoClose:false})) {
      const b=Buffer.from(part); hash.update(b); bytes+=b.length;
      let pos=0;
      while(pos<b.length) {
        const nl=b.indexOf(10,pos), end=nl<0?b.length:nl;
        if (!discard) {
          if(carry.length+end-pos>MAX_LINE) { discard=true; carry=Buffer.alloc(0); invalid++; }
          else carry=Buffer.concat([carry,b.subarray(pos,end)]);
        }
        if(nl<0) break;
        if(!discard) {
          if(validRecord(carry,day)) {
            const date=new Date(JSON.parse(carry.toString('utf8')).timestamp); count++;
            if(!first||date<first) first=date; if(!last||date>last) last=date;
            if(onRecord) await onRecord(Buffer.concat([carry,Buffer.from('\n')]));
          } else invalid++;
        }
        carry=Buffer.alloc(0); discard=false; pos=nl+1;
      }
    }
    if(carry.length&&!discard) invalid++;
    const after=await handle.stat(); if(after.size!==st.size||after.mtimeMs!==st.mtimeMs||bytes!==st.size) throw new Error('log_source_changed');
    return {sha:hash.digest('hex'),bytes,count,invalid,first,last};
  } finally { await handle.close(); }
}
async function syncDirectory(directory:string):Promise<void> {
  if(process.platform==='win32') return;
  const h=await fs.open(directory,'r'); try { await h.sync(); } finally { await h.close(); }
}
export interface RecoveryManifest { source:string; sourceSha:string; sourceBytes:number; validRecords:number; invalidRecords:number; recoveredFile:string|null; recoveredSha:string|null; recoveredAt:string }
export const recoveryManifestPath=(source:string)=>source+'.recovery.json';
export async function readRecoveryManifest(source:string):Promise<RecoveryManifest|null> {
  try {
    const st=await fs.lstat(recoveryManifestPath(source)); if(!st.isFile()||st.size>4096) return null;
    const m=JSON.parse(await fs.readFile(recoveryManifestPath(source),'utf8')) as RecoveryManifest;
    if(m.source!==basename(source)||!(/^[0-9a-f]{64}$/.test(m.sourceSha))||!Number.isSafeInteger(m.sourceBytes)||m.sourceBytes<0||!Number.isSafeInteger(m.validRecords)||m.validRecords<0||!Number.isSafeInteger(m.invalidRecords)||m.invalidRecords<0||!Number.isFinite(Date.parse(m.recoveredAt))||!(m.recoveredFile===null||(isSealedLogFile(m.recoveredFile)&&basename(m.recoveredFile)===m.recoveredFile&&m.recoveredFile.slice(0,10)===m.source.slice(0,10)))||(m.recoveredFile!==null&&!(/^[0-9a-f]{64}$/.test(m.recoveredSha??'')))) return null;
    return m;
  } catch { return null; }
}
async function moveWithoutOverwrite(source:string,dest:string):Promise<void> {
  try { await fs.link(source,dest); }
  catch(e) {
    if((e as NodeJS.ErrnoException).code!=='EEXIST') throw e;
    const [a,b]=await Promise.all([fs.lstat(source),fs.lstat(dest)]);
    if(!a.isFile()||!b.isFile()||a.dev!==b.dev||a.ino!==b.ino) throw e;
  }
  await fs.unlink(source);
}
export async function quarantineOpen(directory:string,name:string,offline=false):Promise<boolean> {
  if(!isOpenLogFile(name)) return false;
  const file=join(directory,name); const st=await fs.lstat(file); if(!st.isFile()) return false;
  if(!offline&&!(await ownerProvenDead(file))) return false;
  const dest=file.slice(0,-5)+'.quarantine';
  // No overwriting another recovery. Hard-link first, then remove original name; same filesystem required.
  await moveWithoutOverwrite(file,dest); clearSegmentOwner(file); return true;
}
export async function quarantineSealed(directory:string,name:string):Promise<void> {
  if(!isSealedLogFile(name)) throw new Error('invalid_segment_name');
  const file=join(directory,name); if(!(await fs.lstat(file)).isFile()) throw new Error('unsafe_segment');
  await moveWithoutOverwrite(file,file+'.quarantine');
}
/** Publish a new immutable segment and manifest. Original remains unchanged. Retried work is deterministic. */
export async function recoverQuarantine(directory:string,name:string):Promise<RecoveryManifest> {
  if(!isQuarantinedLogFile(name)) throw new Error('invalid_quarantine_name');
  const source=join(directory,name), existing=await readRecoveryManifest(source); if(existing) return existing;
  const day=name.slice(0,10), base=name.split('.').slice(0,3).join('.');
  const id=createHash('sha256').update('recovery:'+name).digest('hex').slice(0,32).replace(/^(........)(....)(....)(....)(............)$/,'$1-$2-$3-$4-$5');
  const recoveredFile=`${base}.${id}.ndjson`, final=join(directory,recoveredFile);
  const temp=final+'.'+randomUUID()+'.recovering';
  const out=await fs.open(temp,'wx',0o600); let result:Awaited<ReturnType<typeof inspectSegment>>; const hash=createHash('sha256');
  try {
    try { result=await inspectSegment(source,day,async line=>{ await out.writeFile(line); hash.update(line); }); await out.sync(); }
    finally { await out.close(); }
    const recoveredSha=hash.digest('hex');
    if(result.count) {
      try { await fs.link(temp,final); }
      catch(e) { if((e as NodeJS.ErrnoException).code!=='EEXIST'||(await inspectSegment(final,day)).sha!==recoveredSha) throw e; }
      await syncDirectory(directory);
    }
    const manifest:RecoveryManifest={source:name,sourceSha:result.sha,sourceBytes:result.bytes,validRecords:result.count,invalidRecords:result.invalid,recoveredFile:result.count?recoveredFile:null,recoveredSha:result.count?recoveredSha:null,recoveredAt:new Date().toISOString()};
    const mt=temp+'.json';
    try { const h=await fs.open(mt,'wx',0o600); try { await h.writeFile(JSON.stringify(manifest)); await h.sync(); } finally { await h.close(); } await fs.link(mt,recoveryManifestPath(source)); await syncDirectory(directory); }
    catch(e) { if((e as NodeJS.ErrnoException).code!=='EEXIST') throw e; const prior=await readRecoveryManifest(source); if(!prior||prior.sourceSha!==manifest.sourceSha||prior.recoveredSha!==manifest.recoveredSha) throw new Error('conflicting_recovery_manifest'); return prior; }
    finally { await fs.unlink(mt).catch(()=>undefined); }
    return manifest;
  } finally { await fs.unlink(temp).catch(()=>undefined); }
}
