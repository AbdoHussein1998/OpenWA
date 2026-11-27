import { createRequire } from 'node:module';
import { mkdirSync, lstatSync, openSync, closeSync, chmodSync, statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { HotLogStorage, type HotDatabase } from './log-hot-storage';
import { getArchiveSettings, type HotLogSettings } from './logging-settings';
import type { HotQuery } from './log-hot-query';
import type { IncidentQuery } from './log-incident-query';

export type HotWorkerCommand =
  | { kind: 'scan'; directory: string }
  | { kind: 'prune' } | { kind: 'status' }
  | { kind: 'query'; query: HotQuery }
  | { kind: 'eventDetail'; eventId:string }
  | { kind: 'statistics'; from:number; to:number }
  | { kind: 'liveBatch'; after:number|null }
  | { kind: 'incidentProject' }
  | { kind: 'incidentList'; query: IncidentQuery }
  | { kind: 'incidentDetail'; incidentId:string; limit:number }
  | { kind: 'archiveDone'; archiveId: string }
  | { kind: 'archiveBatch'; day: string; lines: string[] }
  | { kind: 'finishArchive'; archiveId: string; day: string; invalid: number };

if (!parentPort) throw new Error('hot_log_worker_only');
const port = parentPort;
const { filename, settings } = workerData as { filename: string; settings: HotLogSettings };
mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
// Precreate with restricted permissions. Reject symlink/non-regular DB or sidecar paths.
for (const name of [filename, filename+'-wal', filename+'-shm']) {
  try {
    const st = lstatSync(name); if (!st.isFile() || st.isSymbolicLink()) throw new Error('unsafe_hot_db_path');
    chmodSync(name, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (name === filename) closeSync(openSync(name,'wx',0o600));
  }
}
// Already required by the main TypeORM SQLite connection. No new native dependency.
const Driver = createRequire(__filename)('better-sqlite3') as new (filename: string) => HotDatabase;
const storage = new HotLogStorage(new Driver(filename),settings);
const budgets=getArchiveSettings();
let capacityBlocked=false;
let incidentProjectionFailed=false;
function checkCapacity():boolean {
  let free:number|null=null;
  try { const stat=statfsSync(dirname(filename)); free=stat.bavail*stat.bsize; } catch { /* unsupported */ }
  capacityBlocked=storage.logicalBytes()>=budgets.hotMaxBytes || (free!==null&&free<budgets.minFreeBytes);
  return !capacityBlocked;
}
port.on('message', ({id,command}: {id:number;command:HotWorkerCommand}) => {
  try {
    let result: unknown;
    switch (command.kind) {
      case 'scan': result=checkCapacity()?storage.scan(command.directory):{capacityBlocked:true}; break;
      case 'prune': storage.prune(); break;
      case 'status': result={...storage.status(),capacityBlocked:!checkCapacity(),logicalBytes:storage.logicalBytes(),maxLogicalBytes:budgets.hotMaxBytes,incidents:{...storage.incidents.status(),projectionFailed:incidentProjectionFailed}}; break;
      case 'incidentProject':
        try { storage.incidents.prune(); if(checkCapacity()) storage.incidents.project(); incidentProjectionFailed=false; } catch { incidentProjectionFailed=true; }
        break;
      case 'incidentList': if(!storage.incidents.settings.enabled) throw Error('incidents_disabled'); result=storage.incidents.list(command.query); break;
      case 'incidentDetail': if(!storage.incidents.settings.enabled) throw Error('incidents_disabled'); result=storage.incidents.detail(command.incidentId,command.limit); break;
      case 'eventDetail': result=storage.eventDetail(command.eventId); break;
      case 'statistics': result=storage.statistics(command.from,command.to); break;
      case 'liveBatch': result=storage.liveBatch(command.after); break;
      case 'query': result=storage.query(command.query); break;
      case 'archiveDone': result=storage.archiveDone(command.archiveId); break;
      case 'archiveBatch': if(!checkCapacity()) throw new Error('hot_index_capacity_exceeded'); result=storage.archiveBatch(command.day,command.lines); break;
      case 'finishArchive': storage.finishArchive(command.archiveId,command.day,command.invalid); break;
      default: throw new Error('unknown_hot_worker_command');
    }
    port.postMessage({id,ok:true,result});
  } catch { port.postMessage({id,ok:false}); }
});
