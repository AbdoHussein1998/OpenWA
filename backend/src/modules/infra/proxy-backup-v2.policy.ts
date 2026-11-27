import { isSafeSessionName } from '../../common/utils/path-safety';
import { normalizeLegacyNetwork, NETWORK_PROXY_PROTOCOLS } from '../../engine/network/effective-network-config';
import type { NetworkProxyProtocol } from '../../engine/network/effective-network-config';
import { normalizeProxyHost } from '../proxy/proxy-configuration.policy';
import { PROXY_OPERATION_TYPES, PROXY_JOB_ACTIONS } from '../proxy/domain/proxy-policy';

export type Row = Record<string, unknown>;
export type HistoryKind = 'operation'|'job'|'attempt'|'legacy-route';
export interface HistoryRow { kind: HistoryKind; id: string; payload: Row; }
export const BACKUP_VERSION = 2;
export const MAX_INT = 2147483647;
export const LIVE_HISTORY = ['proxy_operations','proxy_reconfiguration_jobs','session_runtime_attempts'] as const;
export const ARCHIVE_TABLE = 'proxy_backup_history';
export function requireBackup(condition: unknown, code = 'PROXY_BACKUP_INVALID'): asserts condition {
  if (!condition) throw new Error(code);
}
export const object = (x: unknown): x is Row => !!x && typeof x === 'object' && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype;
export const uuid = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(x);
export const integer = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= MAX_INT;
export const bool = (x: unknown): boolean => { requireBackup(x === true || x === false || x === 0 || x === 1); return x === true || x === 1; };
const text = (x: unknown, max: number): x is string => typeof x === 'string' && x.length > 0 && x.length <= max && !/[\x00-\x1f\x7f]/.test(x);
const date = (x: unknown): boolean => (typeof x === 'string' || x instanceof Date) && Number.isFinite(new Date(x instanceof Date ? x.getTime() : x).getTime());
const protocol = (x: unknown): x is NetworkProxyProtocol => NETWORK_PROXY_PROTOCOLS.includes(x as NetworkProxyProtocol);
const host = (x: unknown): boolean => typeof x === 'string' && normalizeProxyHost(x) === x;
const nullableId = (x: unknown): boolean => x === null || uuid(x);
const pick = (r: Row, keys: readonly string[]): Row => Object.fromEntries(keys.map(k => [k, r[k]]));
const sameKeys = (r: Row, keys: readonly string[]): boolean => Object.keys(r).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(r,k));
export const scalar = (x: unknown): boolean => x === null || typeof x === 'string' || typeof x === 'boolean' ||
  (typeof x === 'number' && Number.isFinite(x) && (!Number.isInteger(x) || Number.isSafeInteger(x)));
export function portableRow(row: Row): Row {
  return Object.fromEntries(Object.entries(row).map(([key,value]) => {
    const v = value instanceof Date ? value.toISOString() : value;
    requireBackup(scalar(v)); return [key,v];
  }));
}
export function redactProxy(row: Row): Row {
  const required = bool(row.secretRequired);
  requireBackup(row.authMethod === 'username-password' || (!required && row.secretEncrypted === null));
  const output = {...row, secretEncrypted:null, secretRequired:row.authMethod === 'username-password',
    lastTestStatus:null,lastTestAt:null,lastExitIp:null,lastLatencyMs:null};
  validateProxy(output); return output;
}
export function validateProxy(r: Row): void {
  requireBackup(uuid(r.id) && text(r.name,100) && protocol(r.scheme) && host(r.host) && integer(r.port) && r.port >= 1 && r.port <= 65535);
  requireBackup(r.authMethod === 'none' || (r.authMethod === 'username-password' && r.scheme !== 'socks4'));
  requireBackup(r.secretEncrypted === null && bool(r.secretRequired) === (r.authMethod === 'username-password'));
  requireBackup(integer(r.configRevision) && date(r.createdAt) && date(r.updatedAt));
  requireBackup((r.status === 'SAVED' && r.capacity === null && r.deployedAt === null) ||
    (r.status === 'DEPLOYED' && integer(r.capacity) && r.capacity > 0 && date(r.deployedAt)));
  requireBackup(['lastTestStatus','lastTestAt','lastExitIp','lastLatencyMs'].every(k => r[k] === null));
}
function validateConfig(raw: unknown): void {
  requireBackup(typeof raw === 'string');
  const config: unknown = JSON.parse(raw);
  requireBackup(object(config));
  // Opaque historical keys may carry credentials. Reject rather than silently export/drop them.
  for (const [k,v] of Object.entries(config)) {
    requireBackup(k === 'autoRejectCalls' ? v === null || typeof v === 'boolean' :
      k === 'maxReconnectAttempts' ? v === null || (integer(v) && v <= 20) :
      k === 'reconnectBaseDelay' ? v === null || (integer(v) && v >= 1000 && v <= 300000) : false,
      'PROXY_BACKUP_SESSION_CONFIG_UNREVIEWED');
  }
}
const inactive = ['created','disconnected','failed'];
export function redactSession(row: Row): { row: Row; legacy?: HistoryRow } {
  requireBackup(inactive.includes(row.status as string) && ['nodeId','nodeUrl','claimedAt','leaseExpiresAt'].every(k => row[k] === null), 'PROXY_BACKUP_RUNTIME_NOT_QUIESCENT');
  requireBackup(uuid(row.id));
  const legacyRequired = bool(row.legacyProxySecretRequired);
  const hasLegacy = row.proxyUrl !== null;
  requireBackup(!(row.assignedProxyId !== null && (hasLegacy || legacyRequired || row.proxyType !== null)));
  let legacy: HistoryRow | undefined;
  if (hasLegacy) {
    requireBackup(typeof row.proxyUrl === 'string');
    const network = normalizeLegacyNetwork({proxyUrl:row.proxyUrl});
    requireBackup(network.mode === 'proxy');
    legacy = {kind:'legacy-route',id:row.id,payload:{protocol:network.protocol,host:normalizeProxyHost(network.host),port:network.port,authenticationConfigured:!!network.authentication}};
    validateHistory(legacy);
  }
  const output = {...row,proxyUrl:null,proxyType:null,legacyProxySecretRequired:hasLegacy || legacyRequired,
    status:'disconnected',lifecycleIntent:'STOP',everStarted:null};
  validateSession(output); return {row:output,legacy};
}
export function validateSession(r: Row): void {
  requireBackup(uuid(r.id) && isSafeSessionName(r.name) && r.name.length <= 100 && nullableId(r.assignedProxyId));
  requireBackup(nullableId(r.ownerTeamLeaderId) && integer(r.proxyConfigVersion) && integer(r.lifecycleGeneration));
  requireBackup(r.status === 'disconnected' && r.lifecycleIntent === 'STOP' && r.everStarted === null);
  requireBackup(['nodeId','nodeUrl','claimedAt','leaseExpiresAt','proxyUrl','proxyType'].every(k => r[k] === null));
  const legacyRequired = bool(r.legacyProxySecretRequired);
  requireBackup(!(r.assignedProxyId !== null && legacyRequired));
  validateConfig(r.config);
}
const fields: Record<HistoryKind,readonly string[]> = {
  operation:['type','proxyId','status','affectedCount','createdAt','completedAt'],
  job:['operationId','sessionId','reason','action','status','attempts','desiredProxyConfigVersion','desiredLifecycleGeneration','retirementRequired','retirementVerifiedAt','completedAt'],
  attempt:['sessionId','proxyConfigVersion','lifecycleGeneration','runtimeKind','state','reservedAt','retiredAt'],
  'legacy-route':['protocol','host','port','authenticationConfigured'],
};
export function archiveHistory(kind: Exclude<HistoryKind,'legacy-route'>, row: Row): HistoryRow {
  requireBackup(uuid(row.id));
  if (kind === 'job') requireBackup(['leaseOwner','leaseToken','leaseUntil','nextAttemptAt'].every(k => row[k] === null), 'PROXY_BACKUP_PENDING_WORK');
  const result = {kind,id:row.id,payload:pick(row,fields[kind])};
  validateHistory(result); return result;
}
export function validateHistory(h: HistoryRow): void {
  requireBackup(object(h) && sameKeys(h,['kind','id','payload']) && uuid(h.id) && typeof h.kind === 'string' && Object.prototype.hasOwnProperty.call(fields,h.kind) && object(h.payload));
  const p = h.payload;
  requireBackup(sameKeys(p,fields[h.kind]) && Object.values(p).every(scalar));
  if (h.kind === 'operation') requireBackup(PROXY_OPERATION_TYPES.includes(p.type as never) && nullableId(p.proxyId) && p.status === 'COMPLETED' && integer(p.affectedCount) && date(p.createdAt) && date(p.completedAt), 'PROXY_BACKUP_PENDING_WORK');
  else if (h.kind === 'job') requireBackup(uuid(p.operationId) && uuid(p.sessionId) && PROXY_OPERATION_TYPES.includes(p.reason as never) && PROXY_JOB_ACTIONS.includes(p.action as never) && p.status === 'SUCCEEDED' && integer(p.attempts) && integer(p.desiredProxyConfigVersion) && integer(p.desiredLifecycleGeneration) && date(p.completedAt) && (bool(p.retirementRequired) ? date(p.retirementVerifiedAt) : p.retirementVerifiedAt === null || date(p.retirementVerifiedAt)), 'PROXY_BACKUP_PENDING_WORK');
  else if (h.kind === 'attempt') requireBackup(uuid(p.sessionId) && integer(p.proxyConfigVersion) && integer(p.lifecycleGeneration) && ['baileys','chromium-direct','managed-cdp'].includes(p.runtimeKind as string) && p.state === 'RETIRED' && date(p.reservedAt) && date(p.retiredAt), 'PROXY_BACKUP_RUNTIME_NOT_QUIESCENT');
  else requireBackup(protocol(p.protocol) && host(p.host) && integer(p.port) && p.port > 0 && p.port <= 65535 && typeof p.authenticationConfigured === 'boolean');
}
export function validateGraph(proxies: Row[], sessions: Row[], history: HistoryRow[]): void {
  const ids = new Map<string,Row>(); const usage = new Map<string,number>(); const names = new Set<unknown>(); const sessionsSeen = new Map<string,Row>();
  for (const p of proxies) { validateProxy(p); requireBackup(!ids.has(p.id as string)); ids.set(p.id as string,p); }
  for (const s of sessions) {
    validateSession(s); requireBackup(!sessionsSeen.has(s.id as string) && !names.has(s.name)); sessionsSeen.set(s.id as string,s); names.add(s.name);
    if (s.assignedProxyId !== null) { const id = s.assignedProxyId as string; const p = ids.get(id); requireBackup(p?.status === 'DEPLOYED'); usage.set(id,(usage.get(id) ?? 0)+1); }
  }
  for (const [id,used] of usage) requireBackup(used <= (ids.get(id)!.capacity as number));
  const seen = new Set<string>(); const operations = new Map<string,HistoryRow>(); const counts = new Map<string,number>(); const pairs = new Set<string>();
  for (const h of history) { validateHistory(h); const key = `${h.kind}:${h.id}`; requireBackup(!seen.has(key)); seen.add(key); if (h.kind === 'operation') operations.set(h.id,h); }
  for (const h of history) {
    if (h.kind === 'job') { const id = h.payload.operationId as string; const op = operations.get(id); const pair = `${id}:${h.payload.sessionId}`; requireBackup(op && op.payload.type === h.payload.reason && !pairs.has(pair)); pairs.add(pair); counts.set(id,(counts.get(id) ?? 0)+1); }
    if (h.kind === 'attempt') { const s = sessionsSeen.get(h.payload.sessionId as string); if (s) requireBackup(s.everStarted === null && (h.payload.lifecycleGeneration as number) <= (s.lifecycleGeneration as number) && (h.payload.proxyConfigVersion as number) <= (s.proxyConfigVersion as number)); }
  }
  for (const [id,op] of operations) requireBackup((counts.get(id) ?? 0) === op.payload.affectedCount);
}
