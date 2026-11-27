import { promises as fs, readdirSync, lstatSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { getArchiveSettings, type LogArchiveSettings } from './logging-settings';
import { isSealedLogFile, isOpenLogFile, isQuarantinedLogFile } from './log-segment.manager';
import type { AppLogLevel } from './log-entry.interface';

const relevant = (name: string) => isSealedLogFile(name) || isOpenLogFile(name) || isQuarantinedLogFile(name) || name.endsWith('.recovering') || name.endsWith('.recovering.json') || name.endsWith('.recovery.json') || name.endsWith('.open.owner');
export interface DiskSample { spoolBytes: number; quarantineBytes: number; freeBytes: number | null; sampledAt: number; scanFailed: boolean }
export function sampleDiskSync(directory: string): DiskSample {
  let spoolBytes=0, quarantineBytes=0, freeBytes: number|null=null, scanFailed=false;
  try {
    for (const name of readdirSync(directory)) {
      if (!relevant(name)) continue;
      try { const st=lstatSync(join(directory,name)); if (!st.isFile()) continue; spoolBytes+=st.size; if (isQuarantinedLogFile(name)) quarantineBytes+=st.size; }
      catch(e) { if ((e as NodeJS.ErrnoException).code!=='ENOENT') scanFailed=true; }
    }
  } catch { scanFailed=true; }
  try { const disk=statfsSync(directory); freeBytes=disk.bavail*disk.bsize; } catch { /* unsupported or unavailable */ }
  return {spoolBytes,quarantineBytes,freeBytes,sampledAt:Date.now(),scanFailed};
}
export async function sampleDisk(directory: string): Promise<DiskSample> {
  let spoolBytes=0, quarantineBytes=0, freeBytes:number|null=null,scanFailed=false;
  try {
    const entries=await fs.opendir(directory);
    for await (const entry of entries) {
      if (!entry.isFile() || !relevant(entry.name)) continue;
      try { const st=await fs.lstat(join(directory,entry.name)); if (!st.isFile()) continue; spoolBytes+=st.size; if (isQuarantinedLogFile(entry.name)) quarantineBytes+=st.size; }
      catch(e) { if ((e as NodeJS.ErrnoException).code!=='ENOENT') scanFailed=true; }
    }
  } catch(e) { if ((e as NodeJS.ErrnoException).code!=='ENOENT') scanFailed=true; }
  try { const disk=await fs.statfs(directory); freeBytes=disk.bavail*disk.bsize; } catch { /* unsupported */ }
  return {spoolBytes,quarantineBytes,freeBytes,sampledAt:Date.now(),scanFailed};
}
export function admission(sample: DiskSample, bytes: number, level: AppLogLevel, settings: LogArchiveSettings): boolean {
  const critical=level==='fatal'||level==='error'||level==='warn';
  const reserve=critical ? 0 : Math.min(settings.diskReserveBytes, settings.spoolMaxBytes/2);
  return sample.spoolBytes+bytes <= settings.spoolMaxBytes-reserve &&
    (sample.freeBytes===null || sample.freeBytes-bytes >= settings.minFreeBytes+reserve);
}
export class LogDiskBudget {
  private sample?: DiskSample;
  private written=0;
  constructor(private readonly directory:string, readonly settings=getArchiveSettings()) {}
  async allows(bytes:number,level:AppLogLevel):Promise<boolean> {
    if (!this.sample || Date.now()-this.sample.sampledAt>=this.settings.pressureSampleMs) {
      this.sample=await sampleDisk(this.directory); this.written=0;
    }
    return admission(this.adjusted(),bytes,level,this.settings);
  }
  private adjusted(): DiskSample {
    const s=this.sample!; return {...s,spoolBytes:s.spoolBytes+this.written,freeBytes:s.freeBytes===null?null:s.freeBytes-this.written};
  }
  add(bytes:number):void { this.written+=bytes; }
  invalidate():void { this.sample=undefined; }
  status():DiskSample|null { return this.sample ? this.adjusted() : null; }
}
