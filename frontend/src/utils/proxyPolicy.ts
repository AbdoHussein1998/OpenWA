import type { ProxyAssignment, ProxyCapabilities, ProxyEdit, ProxyEndpoint, ProxyOperation, SafeProxy, SessionProxy } from '../types/proxy';
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function proxyBadgeState(proxy?: SessionProxy): 'assigned' | 'direct' | 'unknown' {
  if (proxy?.assigned === true && (proxy.source === 'managed' || proxy.source === 'legacy')) return 'assigned';
  if (proxy?.assigned === false && proxy.source === 'direct') return 'direct';
  return 'unknown';
}
export function validCapacity(value: string, assigned = 0): boolean {
  return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) >= Math.max(1,assigned) && Number(value) <= 2147483647;
}
export function netNewAssignments(selected: readonly string[], assignments: readonly ProxyAssignment[], target: string): number {
  const existing = new Set(assignments.filter(item=>item.proxyId===target).map(item=>item.sessionId));
  return [...new Set(selected)].filter(id=>!existing.has(id)).length;
}
export function canMutateRoutes(caps?: ProxyCapabilities): boolean { return caps?.registryEnabled === true && caps.mutationsEnabled === true; }
export function isOperation(result: SafeProxy | ProxyOperation): result is ProxyOperation { return 'pendingCount' in result; }
export function terminalOperation(op?: ProxyOperation): boolean { return !!op && ['COMPLETED','FAILED','SUPERSEDED'].includes(op.status); }
export function endpointPatch(original: SafeProxy, next: ProxyEndpoint, action: 'retain'|'remove'|'replace', username: string, password: string): ProxyEdit {
  const patch: ProxyEdit = {};
  if (next.name !== original.name) patch.name=next.name;
  if (next.scheme !== original.scheme) patch.scheme=next.scheme;
  if (next.host !== original.host) patch.host=next.host;
  if (next.port !== original.port) patch.port=next.port;
  if (action !== 'retain') patch.secretAction=action;
  if (action === 'replace') { patch.username=username; patch.password=password; }
  return patch;
}
export function changesRoute(patch: ProxyEdit): boolean { return patch.scheme !== undefined || patch.host !== undefined || patch.port !== undefined || patch.secretAction === 'remove' || patch.secretAction === 'replace'; }
// Do not display raw server messages or exception payloads (may include submitted credentials).
const SAFE_CODES = new Set(['PROXY_OFFLINE_ONLY','PORT_BLOCKED','HTTP_ONLY','TUNNEL_TIMEOUT','TUNNEL_REFUSED','RESTRICTED','EGRESS_DENIED','CERTIFICATE','PROXY_CERTIFICATE','OFFLINE','CONNECT_TIMEOUT','TLS_TIMEOUT','EGRESS_TIMEOUT','PROXY_TLS_TIMEOUT','PROXY_TLS','DESTINATION_TLS','PROXY_TEST_REQUIRED','PROXY_FEATURE_DISABLED','PROXY_PHASE_NOT_READY','PROXY_NOT_FOUND','PROXY_FULL','CAPACITY_BELOW_ASSIGNED','PROXY_DELETING','LIFECYCLE_BUSY','PROXY_CONFIGURATION_INVALID','PROXY_PROTOCOL_UNSUPPORTED','PROXY_AUTHENTICATION_UNSUPPORTED','PROXY_ROUTING_UNSUPPORTED','PROXY_ELIGIBILITY_UNCERTAIN','PROXY_SECRET_UNAVAILABLE','RETIREMENT_UNVERIFIED','PROXY_RESTART_FENCED','PROXY_JOB_LEASE_LOST','PROXY_RETRY_REQUESTED','PROXY_RETRY_LIMIT','PROXY_RETRY_NOT_AVAILABLE','PROXY_STORAGE_UNAVAILABLE','PROXY_ROUTE_STATE_INVALID','PROXY_GENERATION_INVALID','PROXY_IDEMPOTENCY_CONFLICT','PROXY_EDIT_IDEMPOTENCY_UNSUPPORTED','PROXY_TEST_RATE_LIMITED','PROXY_TEST_STALE','PROXY_TEST_FAILED','RECONCILIATION_NOT_ENABLED','PROXY_NOT_DEPLOYED','PROXY_ALREADY_DEPLOYED','PROXY_CAPACITY_INVALID','PROXY_SELECTION_INVALID','DNS','CONNECT','AUTH','TLS','EGRESS','TIMEOUT','CONFIG','UNKNOWN_PROXY_ERROR']);
export function safeProxyCode(code: unknown): string | null { return typeof code === 'string' && SAFE_CODES.has(code) ? code : null; }
export function proxyErrorCode(error: unknown): string {
  const e = error as {code?:unknown;status?:unknown} | null;
  return safeProxyCode(e?.code) ?? (typeof e?.status === 'number' && Number.isInteger(e.status) && e.status >= 400 && e.status <= 599 ? `HTTP ${e.status}` : 'UNKNOWN_PROXY_ERROR');
}
