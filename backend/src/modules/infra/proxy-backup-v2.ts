import type { DataSource, EntityManager, QueryRunner, TableColumn } from 'typeorm';
import { EXPORT_TABLES } from './export-tables';
import { withProxyMutationTransaction } from '../proxy/proxy-allocation-lock';
import { configuredNetwork } from '../proxy/proxy-configuration.policy';
import { decryptProxySecret, encryptProxySecret } from '../proxy/proxy-secret.service';
import type { ProxyKeyring } from '../proxy/proxy-secret.service';
import type { NetworkProxyProtocol, ProxyAuthentication } from '../../engine/network/effective-network-config';
import { ARCHIVE_TABLE, BACKUP_VERSION, LIVE_HISTORY, MAX_INT, archiveHistory, bool, integer, object, portableRow,
  redactProxy, redactSession, requireBackup, scalar, uuid, validateGraph, validateHistory } from './proxy-backup-v2.policy';
import type { HistoryRow, Row } from './proxy-backup-v2.policy';
import { assertFreshPairingEnvironment, enrollFreshRestoredSession } from './proxy-restore-fresh.policy';

// Separate from online v1 registry: every migrated table is mandatory; no optional/skipped tables.
export const PORTABLE_TABLES = ['proxies', ...EXPORT_TABLES.map(e => e.table)];
const ALL_TABLES = [...PORTABLE_TABLES, ...LIVE_HISTORY, ARCHIVE_TABLE];
export interface PortableBackup { version: 2; exportedAt: string; tables: Record<string,Row[]>; history: HistoryRow[]; counts: Record<string,number>; }
const quote = (name: string) => `"${name.replace(/"/g,'""')}"`;
const tableName = (source: DataSource, name: string) => source.options.type === 'postgres'
  ? `${quote(source.options.schema ?? 'public')}.${quote(name)}` : quote(name);
const exactKeys = (r: Row, keys: readonly string[]) => Object.keys(r).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(r,k));
function countsFor(tables: Record<string,Row[]>, history: HistoryRow[]): Record<string,number> {
  return Object.fromEntries([...PORTABLE_TABLES.map(k => [k,tables[k].length]), ['history',history.length]]);
}
export function validatePortableBackup(input: unknown): PortableBackup {
  requireBackup(object(input) && exactKeys(input,['version','exportedAt','tables','history','counts']) && input.version === BACKUP_VERSION &&
    typeof input.exportedAt === 'string' && Number.isFinite(Date.parse(input.exportedAt)) && object(input.tables) && Array.isArray(input.history) && object(input.counts));
  requireBackup(exactKeys(input.tables,PORTABLE_TABLES));
  for (const k of PORTABLE_TABLES) {
    const rows = input.tables[k];
    requireBackup(Array.isArray(rows) && rows.every(row => object(row) && Object.values(row).every(scalar)));
  }
  const backup = input as unknown as PortableBackup;
  const counts = countsFor(backup.tables,backup.history);
  requireBackup(exactKeys(backup.counts,Object.keys(counts)) && Object.entries(counts).every(([k,v]) => backup.counts[k] === v));
  validateGraph(backup.tables.proxies,backup.tables.sessions,backup.history);
  // Existing webhook secret-redaction contract, also enforced when reading an archive from disk.
  requireBackup(backup.tables.webhooks.every(r => r.secret === null && r.headers === '{}'));
  return backup;
}

/** Caller must independently quiesce all app/worker replicas and profile owners. This is not a host proof API. */
export function assertOfflineBackupMode(source: DataSource, confirmation: string): void {
  requireBackup(confirmation === 'OFFLINE_ALL_WRITERS_AND_RUNTIME_OWNERS_STOPPED','PROXY_BACKUP_OFFLINE_CONFIRMATION_REQUIRED');
  requireBackup(source.options.synchronize !== true && (source.options.logging === false || source.options.logging === undefined), 'PROXY_BACKUP_UNSAFE_DB_CONFIGURATION');
  requireBackup(exactKeys(Object.fromEntries(source.entityMetadatas.map(m => [m.tableName,true])),ALL_TABLES),'PROXY_BACKUP_METADATA_DRIFT');
}
async function withOfflineTransaction<T>(source: DataSource, confirmation: string, work: (manager: EntityManager,runner: QueryRunner) => Promise<T>): Promise<T> {
  assertOfflineBackupMode(source,confirmation);
  return withProxyMutationTransaction(source,async manager => {
    const runner = manager.queryRunner;
    requireBackup(runner?.isTransactionActive,'PROXY_BACKUP_TRANSACTION_REQUIRED');
    if (source.options.type === 'postgres') {
      // All tables, stable lock order; the shared lock alone does not cover unrelated writers.
      await manager.query(`LOCK TABLE ${[...ALL_TABLES].sort().map(t => tableName(source,t)).join(', ')} IN ACCESS EXCLUSIVE MODE`);
    } else {
      const fk = await manager.query('PRAGMA foreign_keys');
      requireBackup(fk[0]?.foreign_keys === 1,'PROXY_BACKUP_FOREIGN_KEYS_DISABLED');
    }
    return work(manager,runner);
  });
}
type BackupColumn = Pick<TableColumn, 'name' | 'type' | 'isNullable'>;

async function schema(source: DataSource, runner: QueryRunner): Promise<Map<string, BackupColumn[]>> {
  const result = new Map<string, BackupColumn[]>();
  for (const t of ALL_TABLES) {
    if (source.options.type === 'postgres') {
      // The migration-owned search column has no TypeORM metadata row. Reading
      // the catalog also keeps the portable contract independent of sync metadata.
      const columns: Array<BackupColumn & { generated: string; identity: string }> = await runner.query(
        `SELECT column_name AS name, data_type AS type, is_nullable = 'YES' AS "isNullable",
                is_generated AS generated, is_identity AS identity
           FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
        [source.options.schema ?? 'public', t],
      );
      requireBackup(columns.length, 'PROXY_BACKUP_SCHEMA_MISSING');
      const portable = columns.filter(c => !(t === 'messages' && c.name === 'body_ts' &&
        c.generated === 'ALWAYS' && c.type === 'tsvector'));
      requireBackup(portable.every(c => c.generated === 'NEVER' && c.identity === 'NO'),
        'PROXY_BACKUP_SCHEMA_GENERATED_COLUMN');
      result.set(t, portable);
      continue;
    }
    const table = await runner.getTable(t);
    requireBackup(table,'PROXY_BACKUP_SCHEMA_MISSING');
    const columns = table.columns.filter(c => !(t === 'messages' && c.name === 'body_ts'));
    // Unknown generated columns require an explicit portable policy.
    requireBackup(columns.every(c => !c.asExpression && !c.generatedType),'PROXY_BACKUP_SCHEMA_GENERATED_COLUMN');
    result.set(t,columns);
  }
  return result;
}
function assertColumns(row: Row, columns: BackupColumn[]): void {
  requireBackup(exactKeys(row,columns.map(c=>c.name)), 'PROXY_BACKUP_COLUMN_DRIFT');
  requireBackup(columns.every(c => row[c.name] !== null || c.isNullable),'PROXY_BACKUP_NULL_COLUMN');
}
function portableValue(value: unknown, column: BackupColumn, postgres: boolean): unknown {
  requireBackup(scalar(value));
  if (value === null) return null;
  if (column.type === 'boolean' || column.type === 'bool') return postgres ? bool(value) : Number(bool(value));
  if (typeof value === 'boolean') throw new Error('PROXY_BACKUP_COLUMN_TYPE');
  return value;
}
async function insertRow(source: DataSource,manager: EntityManager,table: string,columns: BackupColumn[],row: Row): Promise<void> {
  assertColumns(row,columns);
  const postgres = source.options.type === 'postgres';
  const names = columns.map(c => quote(c.name));
  const values = columns.map(c => portableValue(row[c.name],c,postgres));
  await manager.query(`INSERT INTO ${tableName(source,table)} (${names.join(',')}) VALUES (${names.map((_,i)=>postgres?`$${i+1}`:'?').join(',')})`,values);
}
async function verifyForeignKeys(source: DataSource, manager: EntityManager): Promise<void> {
  if (source.options.type === 'better-sqlite3') requireBackup(!(await manager.query('PRAGMA foreign_key_check')).length,'PROXY_BACKUP_FOREIGN_KEY_VIOLATION');
}
async function readRows(source: DataSource,manager: EntityManager,table: string): Promise<Row[]> {
  return manager.query(`SELECT * FROM ${tableName(source,table)}`);
}
async function checkQuiescent(source: DataSource,manager: EntityManager): Promise<void> {
  const queries = [
    ['sessions',`"nodeId" IS NOT NULL OR "claimedAt" IS NOT NULL OR "leaseExpiresAt" IS NOT NULL OR "nodeUrl" IS NOT NULL OR status NOT IN ('created','disconnected','failed')`],
    ['proxies',`status = 'DELETING'`], ['proxy_operations',`status <> 'COMPLETED'`],
    ['proxy_reconfiguration_jobs',`status <> 'SUCCEEDED' OR "leaseOwner" IS NOT NULL OR "leaseToken" IS NOT NULL OR "leaseUntil" IS NOT NULL OR ("retirementRequired" AND "retirementVerifiedAt" IS NULL)`],
    ['session_runtime_attempts',`state <> 'RETIRED' OR "retiredAt" IS NULL OR "retirementReference" IS NULL`],
  ];
  for (const [table,where] of queries) requireBackup(!(await manager.query(`SELECT 1 FROM ${tableName(source,table)} WHERE ${where} LIMIT 1`)).length,'PROXY_BACKUP_RUNTIME_NOT_QUIESCENT');
}
export async function exportPortableBackup(source: DataSource,confirmation: string): Promise<PortableBackup> {
  return withOfflineTransaction(source,confirmation,async (manager,runner) => {
    const columns = await schema(source,runner);
    await verifyForeignKeys(source,manager);
    await checkQuiescent(source,manager);
    const history: HistoryRow[] = [];
    for (const r of await readRows(source,manager,ARCHIVE_TABLE)) {
      requireBackup(typeof r.payload === 'string');
      const entry = {kind:r.kind,id:r.id,payload:JSON.parse(r.payload)} as HistoryRow; validateHistory(entry); history.push(entry);
    }
    for (const [table,kind] of [['proxy_operations','operation'],['proxy_reconfiguration_jobs','job'],['session_runtime_attempts','attempt']] as const) {
      for (const r of await readRows(source,manager,table)) history.push(archiveHistory(kind,portableRow(r)));
    }
    const tables: Record<string,Row[]> = {};
    for (const t of PORTABLE_TABLES) {
      tables[t] = (await readRows(source,manager,t)).map(raw => {
        // PostgreSQL computed FTS column is regenerated. No inline media budget here: no HTTP body limit.
        if (t === 'messages') delete raw.body_ts;
        if (t === 'proxies') raw = redactProxy(raw);
        if (t === 'sessions') {
          const safe = redactSession(raw); raw = safe.row;
          if (safe.legacy) {
            const prior = history.findIndex(h=>h.kind==='legacy-route'&&h.id===safe.legacy!.id);
            if (prior >= 0) history.splice(prior,1);
            history.push(safe.legacy);
          }
        }
        if (t === 'webhooks') {raw.secret=null; raw.headers='{}';}
        const row=portableRow(raw); assertColumns(row,columns.get(t)!); return row;
      });
    }
    return validatePortableBackup({version:BACKUP_VERSION,exportedAt:new Date().toISOString(),tables,history,counts:countsFor(tables,history)});
  });
}

/** Fresh-target import only. Never deletes/replaces an existing session or a local obligation. */
export async function restorePortableBackup(source: DataSource,confirmation: string,input: unknown, freshPairingConfirmation?: string): Promise<Record<string,number>> {
  const backup = validatePortableBackup(input);
  return withOfflineTransaction(source,confirmation,async(manager,runner)=>{
    const columns=await schema(source,runner);
    for (const table of ALL_TABLES) requireBackup(!(await manager.query(`SELECT 1 FROM ${tableName(source,table)} LIMIT 1`)).length,'PROXY_BACKUP_TARGET_NOT_EMPTY');
    // Opt-in only. Never enroll historical/legacy rows on an existing target.
    if (freshPairingConfirmation !== undefined) assertFreshPairingEnvironment(freshPairingConfirmation);
    const sessionRows = freshPairingConfirmation !== undefined
      ? backup.tables.sessions.map(enrollFreshRestoredSession) : backup.tables.sessions;
    const rowsFor = (t: string): Row[] => t === 'sessions' ? sessionRows : backup.tables[t];
    // Preflight exact schema/columns for ALL rows before the first INSERT.
    for (const t of PORTABLE_TABLES) for (const row of rowsFor(t)) {
      assertColumns(row,columns.get(t)!); columns.get(t)!.forEach(c=>portableValue(row[c.name],c,source.options.type==='postgres'));
    }
    for (const t of PORTABLE_TABLES) for (const row of rowsFor(t)) await insertRow(source,manager,t,columns.get(t)!,row);
    for (const h of backup.history) await insertRow(source,manager,ARCHIVE_TABLE,columns.get(ARCHIVE_TABLE)!,{kind:h.kind,id:h.id,payload:JSON.stringify(h.payload)});
    await verifyForeignKeys(source,manager);
    if (freshPairingConfirmation !== undefined) assertFreshPairingEnvironment(freshPairingConfirmation);
    return backup.counts;
  });
}

export interface PortableProxySecret {
  readonly version: 1;
  readonly kind: 'managed-proxy-credential';
  readonly proxyId: string;
  readonly scheme: NetworkProxyProtocol;
  readonly host: string;
  readonly port: number;
  readonly configRevision: number;
  readonly auth: ProxyAuthentication;
}

export async function exportPortableProxySecret(source: DataSource, confirmation: string, id: string,
  ring: ProxyKeyring): Promise<PortableProxySecret> {
  requireBackup(uuid(id));
  return withOfflineTransaction(source, confirmation, async manager => {
    await checkQuiescent(source, manager);
    const bind = source.options.type === 'postgres' ? '$1' : '?';
    const [proxy]: Row[] = await manager.query(`SELECT * FROM ${tableName(source, 'proxies')} WHERE id=${bind}`, [id]);
    requireBackup(proxy?.authMethod === 'username-password' && !bool(proxy.secretRequired) &&
      typeof proxy.secretEncrypted === 'string' && integer(proxy.configRevision), 'PROXY_BACKUP_PROXY_SECRET_UNAVAILABLE');
    const auth = decryptProxySecret(ring, id, proxy.secretEncrypted);
    const route = configuredNetwork(proxy.scheme as NetworkProxyProtocol, proxy.host as string, proxy.port as number, auth);
    return { version: 1, kind: 'managed-proxy-credential', proxyId: id, scheme: route.protocol,
      host: route.host, port: route.port, configRevision: proxy.configRevision, auth };
  });
}

export function validatePortableProxySecret(input: unknown): PortableProxySecret {
  requireBackup(object(input) && exactKeys(input,
    ['version', 'kind', 'proxyId', 'scheme', 'host', 'port', 'configRevision', 'auth']) &&
    input.version === 1 && input.kind === 'managed-proxy-credential' && uuid(input.proxyId) &&
    integer(input.configRevision) && object(input.auth) && exactKeys(input.auth, ['username','password']),
    'PROXY_BACKUP_PROXY_SECRET_INVALID');
  const secret = input as unknown as PortableProxySecret;
  configuredNetwork(secret.scheme, secret.host, secret.port, secret.auth);
  return secret;
}

/** Offline credential re-provisioning for a redacted managed proxy only. Never clears STOP or creates a route. */
export async function reprovisionPortableProxy(source: DataSource,confirmation: string,id: string,auth: ProxyAuthentication,
  ring: ProxyKeyring, expected?: PortableProxySecret): Promise<void> {
  requireBackup(uuid(id) && object(auth) && exactKeys(auth,['username','password']));
  await withOfflineTransaction(source,confirmation,async manager=>{
    await checkQuiescent(source,manager);
    const pg=source.options.type==='postgres'; const bind=(n:number)=>pg?`$${n}`:'?';
    const proxies: Row[]=await manager.query(`SELECT * FROM ${tableName(source,'proxies')} WHERE id=${bind(1)}`,[id]);
    const p=proxies[0];
    requireBackup(p && p.authMethod==='username-password' && bool(p.secretRequired) && p.secretEncrypted===null && integer(p.configRevision) && p.configRevision<MAX_INT);
    configuredNetwork(p.scheme as NetworkProxyProtocol,p.host as string,p.port as number,auth);
    if (expected) requireBackup(expected.proxyId === id && p.scheme === expected.scheme && p.host === expected.host &&
      p.port === expected.port && p.configRevision === expected.configRevision, 'PROXY_BACKUP_PROXY_SECRET_ROUTE_MISMATCH');
    const sessions: Row[]=await manager.query(`SELECT * FROM ${tableName(source,'sessions')} WHERE "assignedProxyId"=${bind(1)}`,[id]);
    requireBackup(sessions.every(s=>s.lifecycleIntent==='STOP' && integer(s.proxyConfigVersion) && s.proxyConfigVersion<MAX_INT && integer(s.lifecycleGeneration) && s.lifecycleGeneration<MAX_INT),'PROXY_BACKUP_RUNTIME_NOT_QUIESCENT');
    const envelope=encryptProxySecret(ring,id,auth);
    const stamp=new Date().toISOString();
    await manager.query(`UPDATE ${tableName(source,'proxies')} SET "secretEncrypted"=${bind(1)}, "secretRequired"=${bind(2)}, "configRevision"="configRevision"+1, "updatedAt"=${bind(3)} WHERE id=${bind(4)}`,[envelope,pg?false:0,stamp,id]);
    await manager.query(`UPDATE ${tableName(source,'sessions')} SET "proxyConfigVersion"="proxyConfigVersion"+1,"lifecycleGeneration"="lifecycleGeneration"+1,"updatedAt"=${bind(1)} WHERE "assignedProxyId"=${bind(2)}`,[stamp,id]);
  });
}
