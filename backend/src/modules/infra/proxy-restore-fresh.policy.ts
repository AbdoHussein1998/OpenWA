import { lstatSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { requireBackup, bool, integer, MAX_INT, validateSession, type Row } from './proxy-backup-v2.policy';

/** An operator assertion, NOT runtime retirement or remote storage evidence. Fresh-target only. */
export const FRESH_PAIRING_CONFIRMATION = 'ISOLATED_EMPTY_AUTH_STORAGE_ALL_OWNERS_STOPPED_FRESH_PAIRING_SAME_ACCOUNT';
const ROOT_KEYS = ['SESSION_DATA_PATH','BAILEYS_AUTH_DIR','BROWSER_PROFILE_BASE_PATH','BRAVE_PROFILE_PATH','BROWSER_PLUGIN_DURABLE_PROFILE_ROOT'] as const;

function assertEmptyRoot(root: string): void {
  // Inspect every existing ancestor; never follow a symlink, including a dangling one.
  const parts: string[] = [];
  for (let p = root; ; p = dirname(p)) { parts.unshift(p); if (p === dirname(p)) break; }
  for (const p of parts) {
    try {
      const stat = lstatSync(p);
      requireBackup(stat.isDirectory() && !stat.isSymbolicLink(), 'PROXY_BACKUP_AUTH_STORAGE_UNSAFE');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
  requireBackup(readdirSync(root).length === 0, 'PROXY_BACKUP_AUTH_STORAGE_NOT_EMPTY');
}

/** CLI and future application must use the same roots and working directory. No custom
 * plugin storage overrides or other replicas are supported by this offline procedure. */
export function assertFreshPairingEnvironment(confirmation: string, env: NodeJS.ProcessEnv = process.env): void {
  requireBackup(confirmation === FRESH_PAIRING_CONFIRMATION, 'PROXY_BACKUP_FRESH_PAIRING_CONFIRMATION_REQUIRED');
  requireBackup(!env.NODE_URL && env.BROWSER_PACKAGE_CLUSTER_MODE !== 'true', 'PROXY_BACKUP_FRESH_PAIRING_REQUIRES_ISOLATION');
  requireBackup(env.ENGINE_TYPE === 'baileys' || env.ENGINE_TYPE === 'whatsapp-web.js', 'PROXY_BACKUP_FRESH_PAIRING_ENGINE_UNSUPPORTED');
  const roots = ROOT_KEYS.map(k => {
    const value = env[k];
    requireBackup(typeof value === 'string' && isAbsolute(value) && !value.includes('\0') && resolve(value) === value,
      'PROXY_BACKUP_AUTH_ROOT_REQUIRED');
    return value;
  });
  // Historical managed browser namespaces have a fixed cwd-relative root as well.
  roots.push(resolve(process.cwd(),'data','browser-v2-profiles'));
  for (const root of new Set(roots)) assertEmptyRoot(root);
}

/** This is a new target lineage, not proof that a source runtime was retired. The input
 * is already validated as a portable STOP row; only the fresh-target transaction calls this. */
export function enrollFreshRestoredSession(row: Row): Row {
  validateSession(row);
  if (bool(row.legacyProxySecretRequired)) return row; // no implicit direct fallback
  requireBackup(integer(row.lifecycleGeneration) && row.lifecycleGeneration <= MAX_INT - (row.assignedProxyId === null ? 2 : 3) &&
    integer(row.proxyConfigVersion) && (row.assignedProxyId === null || (row.proxyConfigVersion > 0 && row.proxyConfigVersion < MAX_INT)),
    'PROXY_BACKUP_FRESH_PAIRING_VERSION_INVALID');
  return {...row, everStarted:false, lifecycleGeneration:row.lifecycleGeneration+1};
}
