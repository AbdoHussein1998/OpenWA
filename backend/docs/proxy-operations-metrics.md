# Managed proxy observability

For reconciliation, check the following `al_hakim_proxy_events_total` event labels alongside pending age and job state.

| Event | Meaning |
|---|---|
| `deferred_busy` | A session lifecycle command or initialization is still running |
| `deferred_owner` | The worker lacks local ownership and could not finish via durable STOP proof |
| `deferred_claim` | No worker lease was granted, including races and exhausted retries |
| `restart_recovered` | The worker committed the previously activated local replacement under a fresh lease without another launch |

These counters measure observations, so repeated polls can count the same job. Restart jobs excluded before polling while tracking is disabled do not increment them. Include both `restart_committed` and `restart_recovered` when counting successful restart paths.

Additional metrics for the existing authenticated `/api/metrics` endpoint. Configure `METRICS_TOKEN` through the deployment secret manager; never expose the scrape endpoint publicly. This supplement is part of the metric documentation parity gate. The main infrastructure document is unchanged.

**Exported metric names**

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `al_hakim_session_recovery_total` | counter | outcome | Process-local start refusals, evidence evaluations, deduplication, recoveries, restores and drain results |
| `al_hakim_session_last_drain_seconds` | gauge | none | Last completed or failed session drain in this process |
| `al_hakim_session_last_restore_queue_seconds` | gauge | none | Last successful delayed restore from enqueue through startup |
| `al_hakim_proxy_stats_available` | gauge | none | 1 if proxy DB query succeeded, otherwise 0 (other proxy DB gauges omitted) |
| `al_hakim_proxy_deployed` | gauge | none | Number of deployed proxies |
| `al_hakim_proxy_deleting` | gauge | none | Deletion tombstones |
| `al_hakim_proxy_capacity` | gauge | none | Configured deployed capacity |
| `al_hakim_proxy_assigned` | gauge | none | All persisted bindings to deployed proxies, including stopped sessions |
| `al_hakim_proxy_free_slots` | gauge | none | Sum of nonnegative unused capacity per deployed proxy; not verified eligibility |
| `al_hakim_proxy_over_capacity` | gauge | none | Number of deployed proxies over configured capacity |
| `al_hakim_proxy_jobs_pending` | gauge | none | Pending jobs |
| `al_hakim_proxy_jobs_running` | gauge | none | Running jobs |
| `al_hakim_proxy_jobs_failed` | gauge | none | Failed jobs |
| `al_hakim_proxy_retirements_unverified` | gauge | none | Jobs with retirement required or STOP_ONLY and no verification timestamp |
| `al_hakim_proxy_runtime_attempts_open` | gauge | none | Runtime attempts without retirement timestamp |
| `al_hakim_proxy_oldest_unfinished_seconds` | gauge | none | Age since creation of oldest pending/running/failed or unverified job (0 when none) |
| `al_hakim_proxy_events_total` | counter | event | Process-local event observations, not unique jobs |

DB gauges describe the shared data DB, not the local process; do not sum replicas scraping the same database. Use `max` by deployment or select one replica. A free slot does not imply usable credentials, current evidence or supported runtime. Open attempts include legitimate running sessions. A failed job does not imply that a runtime is still alive, and a retirement timestamp alone is not a license to override any fence. Age is calculated from the database clock, clamped at zero for clock skew. Metrics inherit the existing scrape cache and DB timeout policy. The query reads no credentials or runtime handles and does not obtain the allocation lock.

Fixed process-local event labels: `allocation_failed`, `route_rejected` (including expected STOP and missing rows), `evidence_unavailable` (unknown support encountered in managed resolution), `lease_renewal_failed`, `reconciliation_deferred` (caught errors, not all normal deferrals), `restart_fenced`, `retirement_unverified` (failed STOP retry path), `probe_succeeded`, `probe_failed` (committed probe results only), `restart_committed`. Multiple observations may refer to the same operation. No arbitrary user-supplied labels. Counters reset at process restart. Offline backup failures are reported via CLI exit code/safe error and must be collected by the operator's job runner, not by a long-lived application metric.

Suggested initial alerts, tune to the deployment:

- `al_hakim_proxy_stats_available == 0` for 2 minutes: investigate migration/pool/DB availability; don't interpret missing gauges as zero.
- `al_hakim_proxy_over_capacity > 0`: investigate integrity under the shared writer lock; don't unassign automatically.
- `al_hakim_proxy_jobs_failed > 0` or `al_hakim_proxy_oldest_unfinished_seconds > 300` sustained: inspect safe operation progress and exact owner/attempt evidence. Never manually mark retirement verified.
- Increasing `lease_renewal_failed` or `restart_fenced`: inspect DB latency/owner loss, pause new route mutations, preserve all obligations.
