/**
 * Process-local monotonic counters for session reconnect observability, incremented one-for-one in
 * `SessionEngineLifecycle.scheduleReconnect`. Kept as plain in-process counters rather than a `COUNT(*)` over
 * any persisted table because reconnect scheduling itself is not persisted at all — there is no
 * durable source to count, and a pruned/rotated one would be non-monotonic and therefore invalid as a
 * Prometheus `counter` (a prune would look like a counter reset to `rate()`/`increase()`). An
 * in-process counter only resets on restart, which those functions already handle correctly.
 */
let reconnectAttemptsTotal = 0;
let reconnectLoopAlertsTotal = 0;

/** Record one scheduled reconnect attempt (any session). */
export function incrementSessionReconnectAttempts(): void {
  reconnectAttemptsTotal += 1;
}

/** Current process-lifetime total of scheduled reconnect attempts. */
export function getSessionReconnectAttemptsTotal(): number {
  return reconnectAttemptsTotal;
}

/** Record one emitted reconnect-loop alert (every Nth consecutive attempt of a session). */
export function incrementSessionReconnectLoopAlerts(): void {
  reconnectLoopAlertsTotal += 1;
}

/** Current process-lifetime total of emitted reconnect-loop alerts. */
export function getSessionReconnectLoopAlertsTotal(): number {
  return reconnectLoopAlertsTotal;
}

const outcomes = [
  'drain_completed',
  'drain_failed',
  'restore_started',
  'restore_duplicate',
  'ownership_unavailable',
  'runtime_unverified',
  'job_fenced',
  'owner_fenced',
  'evidence_matched',
  'evidence_missing',
  'external_recovered',
] as const;
type Outcome = (typeof outcomes)[number];
const totals = new Map<Outcome, number>();
let lastDrainMs = 0;
let lastQueueMs = 0;
export function recordRecovery(outcome: Outcome, elapsedMs = 0) {
  totals.set(outcome, (totals.get(outcome) ?? 0) + 1);
  if (outcome === 'drain_completed' || outcome === 'drain_failed') lastDrainMs = Math.max(0, elapsedMs);
  if (outcome === 'restore_started') lastQueueMs = Math.max(0, elapsedMs);
}
export function recoveryMetrics() {
  return [
    '# TYPE al_hakim_session_recovery_total counter',
    ...outcomes.map(key => 'al_hakim_session_recovery_total{outcome="' + key + '"} ' + (totals.get(key) ?? 0)),
    '# TYPE al_hakim_session_last_drain_seconds gauge',
    'al_hakim_session_last_drain_seconds ' + lastDrainMs / 1000,
    '# TYPE al_hakim_session_last_restore_queue_seconds gauge',
    'al_hakim_session_last_restore_queue_seconds ' + lastQueueMs / 1000,
  ];
}
