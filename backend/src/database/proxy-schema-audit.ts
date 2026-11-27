/** Read-only, SQLite-only catalog contract. No runtime data or secrets are returned. */
export interface SchemaReader { all(sql: string): Record<string, unknown>[] }
const columns: Record<string, string[]> = {
  sessions: ['id','name','status','ownerTeamLeaderId','targetPhone','phone','pushName','config','assignedProxyId','proxyConfigVersion','lifecycleIntent','lifecycleGeneration','everStarted','legacyProxySecretRequired','proxyUrl','proxyType','connectedAt','lastActiveAt','nodeId','nodeUrl','claimedAt','leaseExpiresAt','createdAt','updatedAt'],
  proxies: ['id','name','scheme','host','port','authMethod','secretEncrypted','secretRequired','status','capacity','configRevision','deployedAt','lastTestStatus','lastTestAt','lastExitIp','lastLatencyMs','createdAt','updatedAt'],
  proxy_operations: ['id','type','proxyId','actorId','endpointScope','idempotencyKey','payloadHash','status','affectedCount','lastErrorCode','completedAt','createdAt','updatedAt'],
  proxy_reconfiguration_jobs: ['id','operationId','sessionId','desiredProxyConfigVersion','desiredLifecycleGeneration','reason','action','status','attempts','lastErrorCode','leaseOwner','leaseToken','leaseUntil','nextAttemptAt','retirementAttemptId','retirementOwnerId','retirementRequired','retirementVerifiedAt','completedAt','createdAt','updatedAt'],
  session_runtime_attempts: ['id','sessionId','ownerId','incarnation','proxyConfigVersion','lifecycleGeneration','runtimeKind','providerFingerprint','state','retirementReference','reservedAt','retiredAt'],
  proxy_backup_history: ['kind','id','payload'],
  proxy_allocation_lock: ['id'],
};
const indexes: [string,string,string[],boolean,boolean][] = [
  ['sessions','IDX_sessions_assigned_proxy',['assignedProxyId'],false,false],
  ['proxies','IDX_proxies_status_id',['status','id'],false,false],
  ['proxy_operations','IDX_proxy_operations_proxy_type',['proxyId','type'],false,false],
  ['proxy_operations','UQ_proxy_operations_idempotency',['actorId','endpointScope','idempotencyKey'],true,false],
  ['proxy_reconfiguration_jobs','UQ_proxy_jobs_operation_session',['operationId','sessionId'],true,false],
  ['proxy_reconfiguration_jobs','IDX_proxy_jobs_status_lease',['status','leaseUntil'],false,false],
  ['proxy_reconfiguration_jobs','IDX_proxy_jobs_session_generation',['sessionId','desiredLifecycleGeneration'],false,false],
  ['proxy_reconfiguration_jobs','IDX_proxy_jobs_status_retry',['status','nextAttemptAt'],false,false],
  ['session_runtime_attempts','IDX_runtime_attempt_session',['sessionId'],false,false],
  ['session_runtime_attempts','UQ_runtime_attempt_open',['sessionId'],true,true],
];
const equal = (a: unknown[], b: unknown[]) => JSON.stringify(a) === JSON.stringify(b);
const normalize = (value: unknown) => String(value ?? '').replace(/[\s"`\[\]()]/g,'').toLowerCase();
const primaryKeys: Record<string,string[]> = {sessions:['id'],proxies:['id'],proxy_operations:['id'],proxy_reconfiguration_jobs:['id'],session_runtime_attempts:['id'],proxy_backup_history:['kind','id'],proxy_allocation_lock:['id']};
const nullable: Record<string,string[]> = {
  sessions:['ownerTeamLeaderId','targetPhone','phone','pushName','assignedProxyId','everStarted','proxyUrl','proxyType','connectedAt','lastActiveAt','nodeId','nodeUrl','claimedAt','leaseExpiresAt'],
  proxies:['secretEncrypted','capacity','deployedAt','lastTestStatus','lastTestAt','lastExitIp','lastLatencyMs'],
  proxy_operations:['proxyId','idempotencyKey','payloadHash','lastErrorCode','completedAt'],
  proxy_reconfiguration_jobs:['lastErrorCode','leaseOwner','leaseToken','leaseUntil','nextAttemptAt','retirementAttemptId','retirementOwnerId','retirementVerifiedAt','completedAt'],
  session_runtime_attempts:['retirementReference','retiredAt'],proxy_backup_history:[],proxy_allocation_lock:[],
};
// Compare the migration's actual CHECK expressions conservatively. Equivalent rewrites
// are reported for review, never silently accepted. Quoted values retain case.
const checks: Record<string,string[]> = {
  sessions:[
    '"proxyConfigVersion" BETWEEN 0 AND 2147483647',
    "lifecycleIntent IN ('UNSPECIFIED','RUN','STOP')",
    '"lifecycleGeneration" BETWEEN 0 AND 2147483647',
  ],
  proxies:[
    "scheme IN ('http','https','socks4','socks5')", 'port BETWEEN 1 AND 65535',
    "authMethod IN ('none','username-password')", "status IN ('SAVED','DEPLOYED','DELETING')",
    'capacity IS NULL OR capacity BETWEEN 1 AND 2147483647',
    "status <> 'DEPLOYED' OR (capacity IS NOT NULL AND deployedAt IS NOT NULL)",
    'configRevision BETWEEN 0 AND 2147483647', 'lastLatencyMs IS NULL OR lastLatencyMs >= 0',
  ],
  proxy_operations:[
    "type IN ('ADMIN_ASSIGN','ADMIN_REASSIGN','ADMIN_UNASSIGN','PROXY_UPDATE','PROXY_DELETE')",
    "status IN ('ACCEPTED','PROCESSING','COMPLETED','FAILED','SUPERSEDED')", 'affectedCount BETWEEN 0 AND 2147483647',
    '(idempotencyKey IS NULL AND payloadHash IS NULL) OR (idempotencyKey IS NOT NULL AND payloadHash IS NOT NULL)',
  ],
  proxy_reconfiguration_jobs:[
    "reason IN ('ADMIN_ASSIGN','ADMIN_REASSIGN','ADMIN_UNASSIGN','PROXY_UPDATE','PROXY_DELETE')",
    "action IN ('RESTART_IF_RUNNING','START_IF_AUTHORIZED','KEEP_STOPPED','STOP_ONLY')",
    "status IN ('PENDING','RUNNING','SUCCEEDED','FAILED','SUPERSEDED')",
    'desiredProxyConfigVersion BETWEEN 0 AND 2147483647','desiredLifecycleGeneration BETWEEN 0 AND 2147483647','attempts BETWEEN 0 AND 2147483647',
  ],
  session_runtime_attempts:[
    'proxyConfigVersion BETWEEN 0 AND 2147483647','lifecycleGeneration BETWEEN 0 AND 2147483647',
    "runtimeKind IN ('baileys','chromium-direct','managed-cdp')", "state IN ('RESERVED','ACTIVE','RETIRING','RETIRED')",
    "(state = 'RETIRED' AND retiredAt IS NOT NULL) OR (state <> 'RETIRED' AND retiredAt IS NULL)",
    "(state IN ('RETIRING','RETIRED') AND retirementReference IS NOT NULL) OR (state IN ('RESERVED','ACTIVE') AND retirementReference IS NULL)",
  ],
  proxy_backup_history:["kind IN ('operation','job','attempt','legacy-route')"],
  proxy_allocation_lock:['id = 1'],
};
function tokens(sql: string): string[] {
  return (sql.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|--[^\r\n]*|\/\*[\s\S]*?\*\/|\s+|[A-Za-z_][A-Za-z0-9_]*|\d+|<>|>=|<=|!=|./g) ?? [])
    .filter(token=>!/^\s|^--|^\/\*/.test(token))
    .map(token=>token.startsWith("'") ? token : token.replace(/^["`\[]|["`\]]$/g,'').toLowerCase());
}
function checkExpressions(sql: string): Set<string> {
  const parts=tokens(sql), result=new Set<string>();
  for(let i=0;i<parts.length-1;i++) {
    if(parts[i]!=='check'||parts[i+1]!=='(') continue;
    let depth=1,j=i+2;
    for(;j<parts.length;j++) {
      if(parts[j]==='(') depth++;
      else if(parts[j]===')' && --depth===0) break;
    }
    if(depth===0){result.add(JSON.stringify(parts.slice(i+2,j)));i=j;}
  }
  return result;
}
export function auditSqliteProxySchema(db: SchemaReader): string[] {
  const issues: string[] = [];
  const catalog = db.all("SELECT name, sql FROM sqlite_master WHERE type='table'");
  const tables = new Set(catalog.map(row=>row.name));
  for (const [table, names] of Object.entries(columns)) {
    if (!tables.has(table)) { issues.push(`MISSING_TABLE:${table}`); continue; }
    const actual = db.all(`PRAGMA table_info("${table}")`);
    for (const name of names) {
      const col = actual.find(row=>row.name===name);
      if (!col) issues.push(`MISSING_COLUMN:${table}.${name}`);
      else if (table !== 'proxy_allocation_lock' && (col.notnull===0) !== nullable[table].includes(name)) issues.push(`NULLABILITY:${table}.${name}`);
    }
    const actualChecks=checkExpressions(String(catalog.find(row=>row.name===table)?.sql ?? ''));
    for(const [index,expression] of checks[table].entries()) {
      if(!actualChecks.has(JSON.stringify(tokens(expression)))) issues.push(`CHECK_CONSTRAINT:${table}:${index+1}`);
    }
    const pk = actual.filter(row=>Number(row.pk)>0).sort((a,b)=>Number(a.pk)-Number(b.pk)).map(row=>row.name);
    if (!equal(pk,primaryKeys[table])) issues.push(`PRIMARY_KEY:${table}`);
  }
  for (const [table,name,keys,unique,partial] of indexes) {
    if (!tables.has(table)) continue;
    const index = db.all(`PRAGMA index_list("${table}")`).find(row=>row.name===name);
    const actual = db.all(`PRAGMA index_info("${name}")`).map(row=>row.name);
    if (!index || index.unique!==Number(unique) || index.partial!==Number(partial) || !equal(actual,keys)) issues.push(`INDEX:${name}`);
    else if (partial) {
      // Exact conservative predicate, not a substring that could accept OR 1=1.
      const sql = db.all("SELECT sql FROM sqlite_master WHERE name='UQ_runtime_attempt_open' AND type='index'")[0]?.sql;
      if (normalize(String(sql).split(/\bWHERE\b/i)[1]).replace(/;$/,'') !== 'retiredatisnull') issues.push(`INDEX_PREDICATE:${name}`);
    }
  }
  for (const [table,from,target] of [['sessions','assignedProxyId','proxies'],['proxy_reconfiguration_jobs','operationId','proxy_operations']]) {
    if (!tables.has(table)) continue;
    const all = db.all(`PRAGMA foreign_key_list("${table}")`);
    const relevant = all.filter(row=>row.from===from);
    if (relevant.length!==1 || relevant[0].table!==target || relevant[0].to!=='id' || relevant[0].on_delete!=='RESTRICT' || all.filter(row=>row.id===relevant[0].id).length!==1) issues.push(`FOREIGN_KEY:${table}.${from}`);
  }
  // Historical references must not become cascading relations to mutable sessions/proxies.
  for (const table of ['proxy_operations','proxy_reconfiguration_jobs','session_runtime_attempts','proxy_backup_history']) {
    if (tables.has(table) && db.all(`PRAGMA foreign_key_list("${table}")`).some(row=>row.table==='sessions'||row.table==='proxies')) issues.push(`HISTORY_FOREIGN_KEY:${table}`);
  }
  if (tables.has('proxy_allocation_lock') && !equal(db.all('SELECT id FROM proxy_allocation_lock ORDER BY id').map(row=>row.id),[1])) issues.push('ALLOCATION_LOCK_SINGLETON');
  // Migration ledger presence and duplicate entries: no inference of applied DDL from a name alone.
  const required = ['AddManagedProxyFoundation1789614000000','AddSessionRuntimeAttempts1789617600000','AddProxyBackupHistory1789621200000'];
  if (!tables.has('migrations')) issues.push('MIGRATION_LEDGER_MISSING');
  else if (!db.all('PRAGMA table_info("migrations")').some(row=>row.name==='name')) issues.push('MIGRATION_LEDGER_INVALID');
  else {
    const names = db.all('SELECT name FROM migrations').map(row=>row.name);
    for (const name of required) if (names.filter(value=>value===name).length!==1) issues.push(`MIGRATION_LEDGER:${name}`);
  }
  return issues;
}
