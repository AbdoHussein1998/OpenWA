/** Phase 1: pure proxy policy. No database, network, engine or feature activation. */
export const PROXY_STATES = ['SAVED', 'DEPLOYED', 'DELETING'] as const;
export type ProxyState = typeof PROXY_STATES[number];
export const PROXY_OPERATION_TYPES = ['ADMIN_ASSIGN', 'ADMIN_REASSIGN', 'ADMIN_UNASSIGN', 'PROXY_UPDATE', 'PROXY_DELETE'] as const;
export type ProxyOperationType = typeof PROXY_OPERATION_TYPES[number];
export const PROXY_JOB_ACTIONS = ['RESTART_IF_RUNNING', 'START_IF_AUTHORIZED', 'KEEP_STOPPED', 'STOP_ONLY'] as const;
export type ProxyJobAction = typeof PROXY_JOB_ACTIONS[number];
export const PROXY_JOB_STATES = ['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'SUPERSEDED'] as const;
export type ProxyJobState = typeof PROXY_JOB_STATES[number];
export const PROXY_OPERATION_STATES = ['ACCEPTED', 'PROCESSING', 'COMPLETED', 'FAILED', 'SUPERSEDED'] as const;
export type ProxyOperationState = typeof PROXY_OPERATION_STATES[number];
export const SESSION_LIFECYCLE_INTENTS = ['UNSPECIFIED', 'RUN', 'STOP'] as const;
export type SessionLifecycleIntent = typeof SESSION_LIFECYCLE_INTENTS[number];

// Persisted capacity will use a signed SQL integer on both supported dialects.
export const MAX_PROXY_CAPACITY = 2_147_483_647;
export type ProxyResolutionErrorCode = 'INVALID_PROXY_RECORD' | 'INVALID_PROXY_CAPACITY' |
  'PROXY_ELIGIBILITY_UNCERTAIN' | 'PROXY_CONFIGURATION_CONFLICT' | 'PROXY_GENERATION_INVALID';
export class ProxyResolutionError extends Error {
  readonly name = 'ProxyResolutionError';
  constructor(readonly code: ProxyResolutionErrorCode) { super(code); }
}

export function assertProxyCapacity(capacity: number): void {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > MAX_PROXY_CAPACITY) {
    throw new ProxyResolutionError('INVALID_PROXY_CAPACITY');
  }
}

/** Count persisted assignments, not online engines. Input must contain one row per session. */
export function countProxyAssignments(rows: readonly { readonly assignedProxyId: string | null }[], proxyId: string): number {
  return rows.reduce((used, row) => used + Number(row.assignedProxyId === proxyId), 0);
}

/** A caller may mark eligibility only from the exact current runtime context.
 * Unknown is NOT unsupported; failures obtaining evidence or secrets must propagate.
 */
export interface ProxyAllocationCandidate {
  readonly id: string;
  readonly status: ProxyState;
  readonly capacity: number | null;
  readonly used: number;
  readonly deployedAt: Date | null;
  readonly eligibility: 'verified' | 'unsupported' | 'unknown';
}
interface RankedCandidate extends ProxyAllocationCandidate {
  readonly capacity: number;
  readonly deployedAt: Date;
}
export type NoEligibleProxy = { readonly kind: 'no-eligible-proxy' };
export type ProxyAllocationDecision = NoEligibleProxy | { readonly kind: 'assigned'; readonly proxyId: string };

function compareCandidates(a: RankedCandidate, b: RankedCandidate): number {
  const left = BigInt(a.used) * BigInt(b.capacity);
  const right = BigInt(b.used) * BigInt(a.capacity);
  if (left !== right) return left < right ? -1 : 1;
  if (a.used !== b.used) return a.used - b.used;
  const time = a.deployedAt.getTime() - b.deployedAt.getTime();
  if (time !== 0) return time;
  return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
}

/** Select a single ID from a transaction-consistent snapshot. Never reserves capacity itself. */
export function selectProxyForCreation(candidates: readonly ProxyAllocationCandidate[]): ProxyAllocationDecision {
  const seen = new Set<string>();
  let best: RankedCandidate | undefined;
  for (const candidate of candidates) {
    if (!candidate.id || seen.has(candidate.id) || !PROXY_STATES.includes(candidate.status) ||
        !Number.isSafeInteger(candidate.used) || candidate.used < 0) {
      throw new ProxyResolutionError('INVALID_PROXY_RECORD');
    }
    seen.add(candidate.id);
    if (candidate.status !== 'DEPLOYED') continue;
    const { capacity, deployedAt, used, eligibility } = candidate;
    if (capacity === null) throw new ProxyResolutionError('INVALID_PROXY_CAPACITY');
    assertProxyCapacity(capacity);
    if (!(deployedAt instanceof Date) || !Number.isFinite(deployedAt.getTime()) || used > capacity) {
      throw new ProxyResolutionError('INVALID_PROXY_RECORD');
    }
    if (used === capacity) continue;
    if (eligibility === 'unsupported') continue;
    if (eligibility !== 'verified') throw new ProxyResolutionError('PROXY_ELIGIBILITY_UNCERTAIN');
    const ranked: RankedCandidate = { ...candidate, capacity, deployedAt };
    if (!best || compareCandidates(ranked, best) < 0) best = ranked;
  }
  return best ? { kind: 'assigned', proxyId: best.id } : { kind: 'no-eligible-proxy' };
}

export const ROUTE_COMMAND_ORIGINS = ['CREATE', 'USER_START', 'BOOT', 'ACTIVATION_RESTORE', 'ADOPTION', 'RECONCILE', 'RECONNECT', 'READ'] as const;
export type RouteCommandOrigin = typeof ROUTE_COMMAND_ORIGINS[number];
export function mayAutoAllocate(origin: RouteCommandOrigin): boolean { return origin === 'CREATE'; }

export interface ProxyAssignmentIntent {
  readonly assignedProxyId: string | null;
  /** A supplied legacy URL, even invalid, is not direct intent. Do not pass the URL here. */
  readonly legacyConfigured: boolean;
  readonly legacyProxySecretRequired: boolean;
}
export type SafeSessionProxy = { readonly assigned: boolean; readonly source: 'managed' | 'legacy' | 'direct' };
export function describeProxyAssignment(intent: ProxyAssignmentIntent): SafeSessionProxy {
  if (intent.assignedProxyId !== null) return { assigned: true, source: 'managed' };
  if (intent.legacyConfigured || intent.legacyProxySecretRequired) return { assigned: true, source: 'legacy' };
  return { assigned: false, source: 'direct' };
}

/** Separate launch validation from safe display; a conflicting binding is never usable. */
export function assertConsistentProxyAssignment(intent: ProxyAssignmentIntent): void {
  if (intent.assignedProxyId !== null && (!intent.assignedProxyId || intent.legacyConfigured || intent.legacyProxySecretRequired)) {
    throw new ProxyResolutionError('PROXY_CONFIGURATION_CONFLICT');
  }
}

/** Deploy with no explicit selection never changes existing sessions. */
export function deploymentChangesExistingSessions(selectedSessionIds: readonly string[]): boolean {
  return selectedSessionIds.length > 0;
}

export interface ReconfigurationIntent {
  readonly lifecycleIntent: SessionLifecycleIntent;
  readonly everStarted: boolean | null;
  /** Derived by the lifecycle owner/durable state, never from a remote process map. */
  readonly runningOrStarting: boolean;
  readonly explicitStartAuthorized: boolean;
}
export function chooseProxyJobAction(operation: ProxyOperationType, intent: ReconfigurationIntent): ProxyJobAction {
  if (operation === 'PROXY_DELETE') return 'STOP_ONLY';
  if (intent.lifecycleIntent === 'RUN' && intent.runningOrStarting) return 'RESTART_IF_RUNNING';
  if (intent.explicitStartAuthorized) return 'START_IF_AUTHORIZED';
  return 'KEEP_STOPPED';
}

/** Only an explicitly authorized start can clear STOP, and only after retirement is proven. */
export function mayStartForProxyIntent(intent: SessionLifecycleIntent, origin: RouteCommandOrigin,
  retirementPending: boolean, explicitStartAuthorized = false): boolean {
  if (retirementPending || origin === 'CREATE' || origin === 'READ') return false;
  if (intent !== 'STOP') return true;
  return explicitStartAuthorized && (origin === 'USER_START' || origin === 'RECONCILE');
}

export interface ProxyDeletionTarget {
  readonly assignedProxyId: string | null;
  readonly proxyConfigVersion: number;
  readonly lifecycleGeneration: number;
}
function nextGeneration(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value >= MAX_PROXY_CAPACITY) {
    throw new ProxyResolutionError('PROXY_GENERATION_INVALID');
  }
  return value + 1;
}
/** Desired-state patch to commit with a STOP_ONLY job.
 * Deliberately excludes identity, status, ownership, auth/profile and credential deletion.
 */
export function planProxyDeletionForSession(proxyId: string, row: ProxyDeletionTarget) {
  if (!proxyId || row.assignedProxyId !== proxyId) return null;
  return {
    patch: { assignedProxyId: null, proxyUrl: null, proxyType: null, legacyProxySecretRequired: false,
      lifecycleIntent: 'STOP' as const, proxyConfigVersion: nextGeneration(row.proxyConfigVersion),
      lifecycleGeneration: nextGeneration(row.lifecycleGeneration) },
    action: 'STOP_ONLY' as const,
  };
}

/** Local status or registry eviction does not count as verified retirement. */
export function mayCompleteProxyJob(input: { readonly retirementVerified: boolean;
  readonly currentFence: boolean; readonly action: ProxyJobAction; readonly routeApplied: boolean }): boolean {
  if (!input.retirementVerified || !input.currentFence) return false;
  return input.action === 'STOP_ONLY' || input.action === 'KEEP_STOPPED' || input.routeApplied;
}
