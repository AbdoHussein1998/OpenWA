import { strict as assert } from 'node:assert';
import {
  assertConsistentProxyAssignment, assertProxyCapacity, chooseProxyJobAction, countProxyAssignments,
  deploymentChangesExistingSessions, describeProxyAssignment, MAX_PROXY_CAPACITY, mayAutoAllocate,
  mayCompleteProxyJob, mayStartForProxyIntent, planProxyDeletionForSession, ProxyResolutionError,
  ROUTE_COMMAND_ORIGINS, selectProxyForCreation, type ProxyAllocationCandidate,
} from './proxy-policy';

const candidate = (id: string, used = 0, capacity = 10,
  extra: Partial<ProxyAllocationCandidate> = {}): ProxyAllocationCandidate => ({
  id, used, capacity, status: 'DEPLOYED', eligibility: 'verified', deployedAt: new Date('2026-11-01T00:00:00Z'), ...extra,
});
const assigned = (proxyId: string) => ({ kind: 'assigned', proxyId });
const noEligible = { kind: 'no-eligible-proxy' };
const throwsCode = (callback: () => unknown, code: string) => assert.throws(callback,
  (error: unknown) => error instanceof ProxyResolutionError && error.code === code);

describe('proxy policy — creation and capacity', () => {
  it('uses normalized utilization, not absolute count', () => {
    assert.deepEqual(selectProxyForCreation([candidate('b', 1, 2), candidate('a', 1, 10)]), assigned('a'));
  });
  it('breaks equal ratios by used count, then deployment time, then lexical ID', () => {
    assert.deepEqual(selectProxyForCreation([candidate('a', 2, 4), candidate('b', 1, 2)]), assigned('b'));
    assert.deepEqual(selectProxyForCreation([candidate('a'), candidate('z', 0, 10, { deployedAt: new Date(0) })]), assigned('z'));
    assert.deepEqual(selectProxyForCreation([candidate('z'), candidate('a')]), assigned('a'));
  });
  it('compares near-equal ratios at the integer boundary exactly', () => {
    const n = MAX_PROXY_CAPACITY;
    // Both ratios are just above one half. The lower ratio has MORE used slots.
    assert.deepEqual(selectProxyForCreation([candidate('a', (n-1)/2, n-2), candidate('z', (n+1)/2, n)]), assigned('z'));
  });
  it('returns no eligible proxy for genuinely empty/full/unsupported/non-deployed pools', () => {
    assert.deepEqual(selectProxyForCreation([]), noEligible);
    assert.deepEqual(selectProxyForCreation([candidate('full', 2, 2), candidate('saved', 0, 2, { status: 'SAVED', capacity: null }),
      candidate('deleting', 0, 2, { status: 'DELETING' }), candidate('unsupported', 0, 2, { eligibility: 'unsupported' })]), noEligible);
  });
  it('rejects unknown evidence even if another candidate is verified', () => {
    throwsCode(() => selectProxyForCreation([candidate('good'), candidate('unknown', 0, 2, { eligibility: 'unknown' })]), 'PROXY_ELIGIBILITY_UNCERTAIN');
  });
  it('rejects contradictory, duplicate, invalid date or over-capacity records', () => {
    for (const rows of [[candidate('a'), candidate('a')], [candidate('a', 3, 2)], [candidate('a', -1)],
      [candidate('a', 0, 2, { deployedAt: new Date(NaN) })]]) {
      throwsCode(() => selectProxyForCreation(rows), 'INVALID_PROXY_RECORD');
    }
  });
  it('bounds capacity to positive signed database integers', () => {
    for (const value of [0, -1, 1.5, NaN, Infinity, MAX_PROXY_CAPACITY + 1]) {
      throwsCode(() => assertProxyCapacity(value), 'INVALID_PROXY_CAPACITY');
    }
    assert.doesNotThrow(() => assertProxyCapacity(1));
    assert.doesNotThrow(() => assertProxyCapacity(MAX_PROXY_CAPACITY));
    throwsCode(() => selectProxyForCreation([candidate('a', 0, 2, { capacity: null })]), 'INVALID_PROXY_CAPACITY');
  });
  it('distributes cap2/cap4 according to the documented deterministic sequence', () => {
    let a = 0; let b = 0; const actual: string[] = [];
    for (let i = 0; i < 7; i++) {
      const result = selectProxyForCreation([candidate('a', a, 2), candidate('b', b, 4)]);
      if (result.kind === 'no-eligible-proxy') { actual.push('direct'); continue; }
      actual.push(result.proxyId); if (result.proxyId === 'a') a++; else b++;
    }
    assert.deepEqual(actual, ['a', 'b', 'b', 'a', 'b', 'b', 'direct']);
  });
  it('counts all assigned rows regardless of runtime status', () => {
    const rows = ['created', 'disconnected', 'ready', 'failed', 'initializing'].map(status => ({ assignedProxyId: 'a', status }));
    const allRows = [...rows, { assignedProxyId: null, status: 'ready' }, { assignedProxyId: 'b', status: 'ready' }];
    assert.equal(countProxyAssignments(allRows, 'a'), 5);
  });
  it('does not authorize allocation from any non-create path', () => {
    assert.deepEqual(ROUTE_COMMAND_ORIGINS.filter(mayAutoAllocate), ['CREATE']);
  });
  it('requires explicit selection for deployment to affect existing sessions', () => {
    assert.equal(deploymentChangesExistingSessions([]), false);
    assert.equal(deploymentChangesExistingSessions(['s1']), true);
  });
});

describe('proxy policy — route intent and retirement', () => {
  const direct = { assignedProxyId: null, legacyConfigured: false, legacyProxySecretRequired: false };
  const stopped = { lifecycleIntent: 'STOP' as const, everStarted: true, runningOrStarting: false, explicitStartAuthorized: false };
  it('projects configured intent independently of connection state and without exposing IDs', () => {
    assert.deepEqual(describeProxyAssignment(direct), { assigned: false, source: 'direct' });
    assert.deepEqual(describeProxyAssignment({ ...direct, assignedProxyId: 'private-id' }), { assigned: true, source: 'managed' });
    assert.deepEqual(describeProxyAssignment({ ...direct, legacyConfigured: true }), { assigned: true, source: 'legacy' });
    assert.deepEqual(describeProxyAssignment({ ...direct, legacyProxySecretRequired: true }), { assigned: true, source: 'legacy' });
  });
  it('rejects mixed legacy and managed routes for launch', () => {
    throwsCode(() => assertConsistentProxyAssignment({ ...direct, assignedProxyId: 'a', legacyConfigured: true }), 'PROXY_CONFIGURATION_CONFLICT');
    throwsCode(() => assertConsistentProxyAssignment({ ...direct, assignedProxyId: 'a', legacyProxySecretRequired: true }), 'PROXY_CONFIGURATION_CONFLICT');
  });
  it('preserves stopped and ambiguous historical intent absent explicit authorization', () => {
    assert.equal(chooseProxyJobAction('ADMIN_ASSIGN', stopped), 'KEEP_STOPPED');
    assert.equal(chooseProxyJobAction('ADMIN_ASSIGN', { ...stopped, lifecycleIntent: 'UNSPECIFIED', everStarted: null }), 'KEEP_STOPPED');
    assert.equal(chooseProxyJobAction('ADMIN_ASSIGN', { ...stopped, lifecycleIntent: 'UNSPECIFIED', everStarted: false }), 'KEEP_STOPPED');
    assert.equal(chooseProxyJobAction('ADMIN_ASSIGN', { ...stopped, explicitStartAuthorized: true }), 'START_IF_AUTHORIZED');
    assert.equal(chooseProxyJobAction('ADMIN_UNASSIGN', { ...stopped, lifecycleIntent: 'RUN', runningOrStarting: true }), 'RESTART_IF_RUNNING');
  });
  it('deletion always means STOP_ONLY even if explicitly authorized to start', () => {
    assert.equal(chooseProxyJobAction('PROXY_DELETE', { ...stopped, lifecycleIntent: 'RUN', runningOrStarting: true, explicitStartAuthorized: true }), 'STOP_ONLY');
  });
  it('clears only matching binding and increments fences without touching identity or auth', () => {
    const row = { id: 'session', phone: 'fixture', assignedProxyId: 'a', proxyConfigVersion: 4, lifecycleGeneration: 8 };
    const result = planProxyDeletionForSession('a', row);
    assert.deepEqual(result, { action: 'STOP_ONLY', patch: { assignedProxyId: null, proxyUrl: null, proxyType: null,
      legacyProxySecretRequired: false, lifecycleIntent: 'STOP', proxyConfigVersion: 5, lifecycleGeneration: 9 } });
    assert.equal(row.assignedProxyId, 'a');
    assert.equal(planProxyDeletionForSession('b', row), null);
    throwsCode(() => planProxyDeletionForSession('a', { ...row, lifecycleGeneration: MAX_PROXY_CAPACITY }), 'PROXY_GENERATION_INVALID');
  });
  it('blocks resurrection by boot/reconnect/adoption/restore after persisted STOP', () => {
    for (const origin of ['BOOT', 'RECONNECT', 'ADOPTION', 'ACTIVATION_RESTORE'] as const) {
      assert.equal(mayStartForProxyIntent('STOP', origin, false, true), false);
    }
    assert.equal(mayStartForProxyIntent('STOP', 'USER_START', false), false);
    assert.equal(mayStartForProxyIntent('STOP', 'USER_START', true, true), false);
    assert.equal(mayStartForProxyIntent('STOP', 'USER_START', false, true), true);
    assert.equal(mayStartForProxyIntent('RUN', 'RECONNECT', true), false);
    assert.equal(mayStartForProxyIntent('UNSPECIFIED', 'BOOT', false), true);
  });
  it('requires verified retirement and current fence, plus applied route for restart', () => {
    const base = { retirementVerified: false, currentFence: true, action: 'STOP_ONLY' as const, routeApplied: false };
    assert.equal(mayCompleteProxyJob(base), false);
    assert.equal(mayCompleteProxyJob({ ...base, retirementVerified: true, currentFence: false }), false);
    assert.equal(mayCompleteProxyJob({ ...base, retirementVerified: true }), true);
    assert.equal(mayCompleteProxyJob({ ...base, retirementVerified: true, action: 'RESTART_IF_RUNNING' }), false);
    assert.equal(mayCompleteProxyJob({ ...base, retirementVerified: true, action: 'RESTART_IF_RUNNING', routeApplied: true }), true);
  });
});
