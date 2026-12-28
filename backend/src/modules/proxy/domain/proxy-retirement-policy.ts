import type { ProxyReconfigurationJob } from '../entities/proxy-reconfiguration-job.entity';
import type { Session } from '../../session/entities/session.entity';

export function isSupportedRetirementAttemptId(value: string | null): boolean {
  return value !== null && /^(?:baileys|managed-cdp|chromium-direct|chromium-direct-local|chromium-direct-unlaunched):[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
}

/** Optional retiredLineage must come from the transactional attempt ledger, never caller input.
 * No registry entry, disconnected status and expired leases are NOT termination evidence. */
export function canCompleteNeverStartedStop(row: Pick<Session, 'id'|'everStarted'|'nodeId'|'leaseExpiresAt'|'claimedAt'|'lifecycleIntent'|'lifecycleGeneration'|'proxyConfigVersion'|'status'>,
  job: Pick<ProxyReconfigurationJob, 'sessionId'|'action'|'status'|'retirementRequired'|'retirementVerifiedAt'|'retirementOwnerId'|'retirementAttemptId'|'desiredLifecycleGeneration'|'desiredProxyConfigVersion'|'leaseOwner'|'leaseUntil'>, retiredLineage = false): boolean {
  return row.id === job.sessionId && (row.everStarted === false || (row.everStarted === true && retiredLineage)) && row.nodeId === null &&
    row.leaseExpiresAt === null && row.claimedAt === null && row.lifecycleIntent === 'STOP' &&
    (row.status === 'created' || row.status === 'disconnected') &&
    job.status === 'PENDING' && job.retirementRequired === true && job.retirementVerifiedAt === null &&
    job.retirementOwnerId === null && job.retirementAttemptId === null && job.leaseOwner === null && job.leaseUntil === null &&
    (job.action === 'KEEP_STOPPED' || job.action === 'STOP_ONLY') &&
    row.lifecycleGeneration === job.desiredLifecycleGeneration && row.proxyConfigVersion === job.desiredProxyConfigVersion;
}
