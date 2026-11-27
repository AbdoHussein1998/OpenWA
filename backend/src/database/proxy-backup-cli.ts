/** Standalone, offline only. Never import this entry point into AppModule. */
import { readPrivateBackupJson, writePrivateBackupJson } from './proxy-backup-file';
import { exportPortableBackup, restorePortableBackup, reprovisionPortableProxy, exportPortableProxySecret,
  validatePortableProxySecret } from '../modules/infra/proxy-backup-v2';
import { parseProxyKeyring, type ProxyKeyring } from '../modules/proxy/proxy-secret.service';
import { requireBackup, object } from '../modules/infra/proxy-backup-v2.policy';
import type { ProxyAuthentication } from '../engine/network/effective-network-config';
import { exportBaileysAuthBackup, prepareBaileysAuthRestore } from './baileys-auth-backup';
import { openAuthBackup, publishEncryptedBackup, readBackupFile, sealAuthBackup } from './authenticated-backup-file';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

const MAX_FILE_BYTES=512*1024*1024;
async function main():Promise<void>{
  // Load the data-source inside the guarded entry point, including CLI env loading.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { default: dataSource } = require('./data-source') as typeof import('./data-source');
  const confirmation = process.env.PROXY_BACKUP_OFFLINE_CONFIRMATION ?? '';
  const [command,path,extra,...rest]=process.argv.slice(2);
  requireBackup(confirmation==='OFFLINE_ALL_WRITERS_AND_RUNTIME_OWNERS_STOPPED','PROXY_BACKUP_OFFLINE_CONFIRMATION_REQUIRED');
  requireBackup(!!path && !rest.length &&
    ((['export','restore','restore-fresh','export-auth-v3','reprovision-sealed'].includes(command) && extra === undefined) ||
      (['reprovision','prepare-auth-v3','export-proxy-secret'].includes(command) && !!extra)), 'PROXY_BACKUP_COMMAND_INVALID');
  if (command === 'export-auth-v3' || command === 'prepare-auth-v3') {
    // Both commands require explicit single-owner, Linux SQLite staging settings.
    requireBackup(process.env.ENGINE_TYPE === 'baileys' && !process.env.NODE_URL &&
      process.env.BROWSER_PACKAGE_CLUSTER_MODE !== 'true', 'PROXY_BACKUP_AUTH_ENGINE_UNSUPPORTED');
    const keyPath = process.env.PROXY_AUTH_BACKUP_KEY_FILE;
    requireBackup(keyPath, 'PROXY_BACKUP_AUTH_KEY_REQUIRED');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { default: mainSource } = require('./data-source-main') as typeof import('./data-source-main');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const engineVersion = (require('@whiskeysockets/baileys/package.json') as { version: string }).version;
    const key = await readBackupFile(keyPath, 32);
    try {
      requireBackup(key.length === 32, 'PROXY_BACKUP_AUTH_KEY_INVALID');
      const settings = { key, confirmation, engineVersion };
      if (command === 'prepare-auth-v3') {
        const directory = await prepareBaileysAuthRestore(dataSource.options, mainSource.options, path, extra!, settings);
        console.log(JSON.stringify({ staged: true, version: 3, directory }));
      } else {
        const root = process.env.BAILEYS_AUTH_DIR;
        requireBackup(root && process.env.DATABASE_NAME && process.env.MAIN_DATABASE_NAME,
          'PROXY_BACKUP_AUTH_ROOT_REQUIRED');
        requireBackup(dataSource.options.type === 'better-sqlite3' && mainSource.options.type === 'better-sqlite3',
          'PROXY_BACKUP_AUTH_SQLITE_REQUIRED');
        for (const database of [dataSource.options.database, mainSource.options.database]) {
          requireBackup(isAbsolute(database) && resolve(database) === database &&
            await realpath(database) === database, 'PROXY_BACKUP_AUTH_STORAGE_UNSAFE');
          const info = await lstat(database);
          requireBackup(info.isFile() && info.nlink === 1 && info.uid === process.getuid?.() && (info.mode & 0o022) === 0,
            'PROXY_BACKUP_AUTH_STORAGE_UNSAFE');
        }
        await dataSource.initialize();
        try {
          await mainSource.initialize();
          try { await exportBaileysAuthBackup(dataSource, mainSource, root, path, settings); }
          finally { await mainSource.destroy(); }
        } finally { await dataSource.destroy(); }
        console.log(JSON.stringify({ exported: true, version: 3 }));
      }
    } finally { key.fill(0); }
    return;
  }
  requireBackup(dataSource.options.logging===false || dataSource.options.logging===undefined,'PROXY_BACKUP_UNSAFE_DB_CONFIGURATION');
  requireBackup(typeof process.env.DATABASE_NAME==='string' && process.env.DATABASE_NAME.trim().length>0,'PROXY_BACKUP_DATABASE_NAME_REQUIRED');
  await dataSource.initialize();
  try {
    requireBackup(!await dataSource.showMigrations(),'PROXY_BACKUP_MIGRATIONS_PENDING');
    if(command==='export'){const backup=await exportPortableBackup(dataSource,confirmation);await writePrivateBackupJson(path,backup,MAX_FILE_BYTES);console.log(JSON.stringify({exported:true,counts:backup.counts}));}
    else if(command==='restore'||command==='restore-fresh'){const data=await readPrivateBackupJson(path,MAX_FILE_BYTES);const fresh=command==='restore-fresh';const counts=await restorePortableBackup(dataSource,confirmation,data,fresh?(process.env.PROXY_BACKUP_FRESH_PAIRING_CONFIRMATION ?? ''):undefined);console.log(JSON.stringify({restored:true,freshPairing:fresh,counts}));}
    else if (command === 'export-proxy-secret' || command === 'reprovision-sealed') {
      const keyPath = process.env.PROXY_AUTH_BACKUP_KEY_FILE;
      requireBackup(keyPath, 'PROXY_BACKUP_AUTH_KEY_REQUIRED');
      const key = await readBackupFile(keyPath, 32);
      let ring: ProxyKeyring | undefined;
      try {
        requireBackup(key.length === 32, 'PROXY_BACKUP_AUTH_KEY_INVALID');
        ring = parseProxyKeyring(process.env.PROXY_SECRET_ACTIVE_KEY_ID, process.env.PROXY_SECRET_KEYS_JSON);
        if (command === 'export-proxy-secret') {
          const secret = await exportPortableProxySecret(dataSource, confirmation, extra!, ring);
          const plain = Buffer.from(JSON.stringify(secret));
          try { await publishEncryptedBackup(path, sealAuthBackup(plain, key)); }
          finally { plain.fill(0); }
          console.log('PROXY_BACKUP_SECRET_EXPORTED');
        } else {
          const plain = openAuthBackup(await readBackupFile(path, 8192), key);
          try {
            const secret = validatePortableProxySecret(JSON.parse(plain.toString('utf8')));
            await reprovisionPortableProxy(dataSource, confirmation, secret.proxyId, secret.auth, ring, secret);
          } finally { plain.fill(0); }
          console.log('PROXY_BACKUP_SECRET_REPROVISIONED');
        }
      } finally {
        key.fill(0);
        for (const secret of ring?.keys.values() ?? []) secret.fill(0);
      }
    }
    else {const auth=await readPrivateBackupJson(extra!,8192);requireBackup(object(auth)); const ring=parseProxyKeyring(process.env.PROXY_SECRET_ACTIVE_KEY_ID,process.env.PROXY_SECRET_KEYS_JSON);await reprovisionPortableProxy(dataSource,confirmation,path,auth as unknown as ProxyAuthentication,ring);console.log('PROXY_BACKUP_SECRET_REPROVISIONED');}
  } finally {await dataSource.destroy();}
}
if(require.main===module) void main().catch((error:unknown)=>{
  const message=error instanceof Error?error.message:'';
  // Only fixed-form internal codes, never raw SQL/parse errors or stack traces.
  const code=/^PROXY_BACKUP_[A-Z_]+$/.test(message)?message:'PROXY_BACKUP_COMMAND_FAILED';
  console.error(code);process.exitCode=1;
});
