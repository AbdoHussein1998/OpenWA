/** Standalone, offline only. Never import this entry point into AppModule. */
import { readPrivateBackupJson, writePrivateBackupJson } from './proxy-backup-file';
import { exportPortableBackup, restorePortableBackup, reprovisionPortableProxy } from '../modules/infra/proxy-backup-v2';
import { parseProxyKeyring } from '../modules/proxy/proxy-secret.service';
import { requireBackup, object } from '../modules/infra/proxy-backup-v2.policy';
import type { ProxyAuthentication } from '../engine/network/effective-network-config';

const MAX_FILE_BYTES=512*1024*1024;
async function main():Promise<void>{
  // Load the data-source inside the guarded entry point, including CLI env loading.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { default: dataSource } = require('./data-source') as typeof import('./data-source');
  const confirmation = process.env.PROXY_BACKUP_OFFLINE_CONFIRMATION ?? '';
  const [command,path,extra,...rest]=process.argv.slice(2);
  requireBackup(confirmation==='OFFLINE_ALL_WRITERS_AND_RUNTIME_OWNERS_STOPPED','PROXY_BACKUP_OFFLINE_CONFIRMATION_REQUIRED');
  requireBackup(!!path && !rest.length && ((['export','restore','restore-fresh'].includes(command)&&extra===undefined)||(command==='reprovision'&&!!extra)),'PROXY_BACKUP_COMMAND_INVALID');
  requireBackup(dataSource.options.logging===false || dataSource.options.logging===undefined,'PROXY_BACKUP_UNSAFE_DB_CONFIGURATION');
  requireBackup(typeof process.env.DATABASE_NAME==='string' && process.env.DATABASE_NAME.trim().length>0,'PROXY_BACKUP_DATABASE_NAME_REQUIRED');
  await dataSource.initialize();
  try {
    requireBackup(!await dataSource.showMigrations(),'PROXY_BACKUP_MIGRATIONS_PENDING');
    if(command==='export'){const backup=await exportPortableBackup(dataSource,confirmation);await writePrivateBackupJson(path,backup,MAX_FILE_BYTES);console.log(JSON.stringify({exported:true,counts:backup.counts}));}
    else if(command==='restore'||command==='restore-fresh'){const data=await readPrivateBackupJson(path,MAX_FILE_BYTES);const fresh=command==='restore-fresh';const counts=await restorePortableBackup(dataSource,confirmation,data,fresh?(process.env.PROXY_BACKUP_FRESH_PAIRING_CONFIRMATION ?? ''):undefined);console.log(JSON.stringify({restored:true,freshPairing:fresh,counts}));}
    else {const auth=await readPrivateBackupJson(extra!,8192);requireBackup(object(auth)); const ring=parseProxyKeyring(process.env.PROXY_SECRET_ACTIVE_KEY_ID,process.env.PROXY_SECRET_KEYS_JSON);await reprovisionPortableProxy(dataSource,confirmation,path,auth as unknown as ProxyAuthentication,ring);console.log('PROXY_BACKUP_SECRET_REPROVISIONED');}
  } finally {await dataSource.destroy();}
}
if(require.main===module) void main().catch((error:unknown)=>{
  const message=error instanceof Error?error.message:'';
  // Only fixed-form internal codes, never raw SQL/parse errors or stack traces.
  const code=/^PROXY_BACKUP_[A-Z_]+$/.test(message)?message:'PROXY_BACKUP_COMMAND_FAILED';
  console.error(code);process.exitCode=1;
});
