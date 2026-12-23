/** Bounded process-local counters. Never attach session IDs, proxy endpoints or error text. */
const events = ['allocation_failed', 'route_rejected', 'evidence_unavailable', 'lease_renewal_failed',
  'deferred_busy', 'deferred_owner', 'deferred_claim', 'restart_recovered',
  'reconciliation_deferred', 'restart_fenced', 'retirement_unverified', 'probe_succeeded', 'probe_failed', 'restart_committed'] as const;
type ProxyMetricEvent = typeof events[number];
const counts = new Map<ProxyMetricEvent, number>();
export function recordProxyMetric(event: ProxyMetricEvent): void {
  if (events.includes(event)) counts.set(event, (counts.get(event) ?? 0) + 1);
}
export function renderProxyMetrics(): string[] {
  return ['# HELP al_hakim_proxy_events_total Proxy lifecycle observations since process start (not unique operations).',
    '# TYPE al_hakim_proxy_events_total counter',
    ...events.map(event => `al_hakim_proxy_events_total{event="${event}"} ${counts.get(event) ?? 0}`)];
}

export interface ProxyInventoryMetrics {
  deployed: number; deleting: number; capacity: number; assigned: number; free: number;
  overCapacity: number; pending: number; running: number; failed: number; unverified: number;
  openAttempts: number; oldestUnfinishedSeconds: number;
}
interface MetricSource {
  options: { type: string; schema?: string };
  query(sql: string): Promise<unknown>;
}
function nonnegative(value: unknown): number {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value))) throw new Error('PROXY_METRIC_INVALID');
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > Number.MAX_SAFE_INTEGER) throw new Error('PROXY_METRIC_INVALID');
  return n;
}
/** One read-only statement gives a consistent snapshot without the mutation lock or credential columns.
 * Capacity is configured, not a claim of current route eligibility. Shared DB gauges are replicated across nodes. */
export async function readProxyInventoryMetrics(source: MetricSource): Promise<ProxyInventoryMetrics> {
  const pg = source.options.type === 'postgres';
  if (!pg && source.options.type !== 'better-sqlite3' && source.options.type !== 'sqlite') throw new Error('PROXY_METRIC_DIALECT');
  const table = (name: string) => pg ? `"${(source.options.schema ?? 'public').replace(/"/g, '""')}"."${name}"` : `"${name}"`;
  const age = pg ? `EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP AT TIME ZONE 'UTC' - "createdAt"))`
    : `(julianday('now') - julianday("createdAt")) * 86400`;
  const result = await source.query(`WITH inventory AS (
    SELECT p."status", p."capacity", COUNT(s."id") AS used
    FROM ${table('proxies')} p LEFT JOIN ${table('sessions')} s ON s."assignedProxyId" = p."id"
    GROUP BY p."id", p."status", p."capacity"
  ), jobs AS (
    SELECT COUNT(CASE WHEN "status" = 'PENDING' THEN 1 END) AS pending,
      COUNT(CASE WHEN "status" = 'RUNNING' THEN 1 END) AS running,
      COUNT(CASE WHEN "status" = 'FAILED' THEN 1 END) AS failed,
      COUNT(CASE WHEN ("retirementRequired" = true OR "action" = 'STOP_ONLY') AND "retirementVerifiedAt" IS NULL THEN 1 END) AS unverified,
      COALESCE(MAX(CASE WHEN "status" IN ('PENDING','RUNNING','FAILED') OR
        (("retirementRequired" = true OR "action" = 'STOP_ONLY') AND "retirementVerifiedAt" IS NULL) THEN ${age} ELSE 0 END),0) AS oldest
    FROM ${table('proxy_reconfiguration_jobs')}
  ) SELECT
    COUNT(CASE WHEN "status" = 'DEPLOYED' THEN 1 END) AS deployed,
    COUNT(CASE WHEN "status" = 'DELETING' THEN 1 END) AS deleting,
    COALESCE(SUM(CASE WHEN "status" = 'DEPLOYED' THEN "capacity" ELSE 0 END),0) AS capacity,
    COALESCE(SUM(CASE WHEN "status" = 'DEPLOYED' THEN used ELSE 0 END),0) AS assigned,
    COALESCE(SUM(CASE WHEN "status" = 'DEPLOYED' AND "capacity" > used THEN "capacity" - used ELSE 0 END),0) AS free,
    COUNT(CASE WHEN "status" = 'DEPLOYED' AND used > "capacity" THEN 1 END) AS overcapacity,
    (SELECT pending FROM jobs) AS pending, (SELECT running FROM jobs) AS running,
    (SELECT failed FROM jobs) AS failed, (SELECT unverified FROM jobs) AS unverified,
    (SELECT oldest FROM jobs) AS oldest,
    (SELECT COUNT(*) FROM ${table('session_runtime_attempts')} WHERE "retiredAt" IS NULL) AS openattempts
    FROM inventory`);
  if (!Array.isArray(result) || result.length !== 1 || !result[0]) throw new Error('PROXY_METRIC_INVALID');
  const row = result[0] as Record<string, unknown>;
  const oldest = Number(row.oldest);
  if (row.oldest === null || row.oldest === undefined || !Number.isFinite(oldest)) throw new Error('PROXY_METRIC_INVALID');
  return { deployed: nonnegative(row.deployed), deleting: nonnegative(row.deleting), capacity: nonnegative(row.capacity),
    assigned: nonnegative(row.assigned), free: nonnegative(row.free), overCapacity: nonnegative(row.overcapacity),
    pending: nonnegative(row.pending), running: nonnegative(row.running), failed: nonnegative(row.failed),
    unverified: nonnegative(row.unverified), openAttempts: nonnegative(row.openattempts), oldestUnfinishedSeconds: Math.floor(Math.max(0, oldest)) };
}
