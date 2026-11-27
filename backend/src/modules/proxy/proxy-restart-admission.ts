import { ConflictException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { Session } from '../session/entities/session.entity';
import { ProxyReconfigurationJob } from './entities/proxy-reconfiguration-job.entity';
import { SessionRuntimeAttempt } from './entities/session-runtime-attempt.entity';
import type { ProxyJobLease } from './proxy-job-store.service';

/** Internal, secret-bearing authorization. Never include in DTOs, hooks or logs. */
export interface ProxyRestartAdmission {
  readonly lease: ProxyJobLease;
  readonly replacementId: string;
}
export const restartConflict = () => new ConflictException({code:'PROXY_RESTART_FENCED'});
export function isRestartAction(action: ProxyReconfigurationJob['action']): boolean {
  return action === 'RESTART_IF_RUNNING' || action === 'START_IF_AUTHORIZED';
}

/** Use with the shared lock for writes; point-in-time checks for adapter admission reads. */
export async function requireRestartClaim(manager: EntityManager, row: Session, lease: ProxyJobLease, incarnation: string) {
  const job = await manager.getRepository(ProxyReconfigurationJob).createQueryBuilder('job')
    .addSelect('job.leaseToken').where('job.id = :id',{id:lease.jobId}).getOne();
  const now = new Date();
  if (!job || !isRestartAction(job.action) || job.reason === 'PROXY_DELETE' || job.sessionId !== row.id ||
      job.status !== 'RUNNING' || job.leaseToken !== lease.token || job.leaseOwner !== lease.owner ||
      !job.leaseUntil || job.leaseUntil <= now || !job.retirementRequired || job.retirementVerifiedAt ||
      row.nodeId !== lease.owner || !row.claimedAt || !row.leaseExpiresAt || row.leaseExpiresAt <= now ||
      lease.ownerClaimedAt !== row.claimedAt.getTime() || lease.incarnation !== incarnation ||
      (job.retirementOwnerId && job.retirementOwnerId !== lease.owner) ||
      row.lifecycleGeneration !== lease.generation || row.proxyConfigVersion !== lease.version ||
      job.desiredLifecycleGeneration !== lease.generation || job.desiredProxyConfigVersion !== lease.version ||
      (job.action === 'RESTART_IF_RUNNING' && row.lifecycleIntent !== 'RUN') ||
      !['RUN','STOP','UNSPECIFIED'].includes(row.lifecycleIntent)) throw restartConflict();
  const jobs = await manager.getRepository(ProxyReconfigurationJob).findBy({sessionId:row.id});
  if (jobs.some(other => other.id !== job.id && (['PENDING','RUNNING'].includes(other.status) ||
      ((other.retirementRequired || other.action === 'STOP_ONLY') && !other.retirementVerifiedAt)))) throw restartConflict();
  return job;
}

/** No historical/legacy proof inference. A replacement is at the job's unique generation.
 * Once one has been admitted, even a retired failed replacement cannot be launched again
 * by this job: recovery must explicitly reconcile that attempt rather than replay startup. */
export async function requireRestartLineage(manager: EntityManager, row: Session, job: ProxyReconfigurationJob,
  replacementId?: string, requireActive = false, incarnation?: string) {
  const history = await manager.getRepository(SessionRuntimeAttempt).findBy({sessionId:row.id});
  const prior = history.filter(a => a.lifecycleGeneration < job.desiredLifecycleGeneration);
  const current = history.filter(a => a.lifecycleGeneration >= job.desiredLifecycleGeneration);
  if (prior.some(a => a.state !== 'RETIRED' || !a.retiredAt || !a.retirementReference ||
      a.proxyConfigVersion > job.desiredProxyConfigVersion)) throw restartConflict();
  if (job.retirementAttemptId && (!job.retirementOwnerId || !prior.some(a =>
      a.retirementReference === job.retirementAttemptId && a.ownerId === job.retirementOwnerId))) throw restartConflict();
  if (current.length > 1 || (current.length && !replacementId)) throw restartConflict();
  const replacement = current[0];
  if (replacement && (replacement.id !== replacementId || replacement.lifecycleGeneration !== job.desiredLifecycleGeneration ||
      replacement.proxyConfigVersion !== job.desiredProxyConfigVersion || replacement.ownerId !== row.nodeId ||
      replacement.incarnation !== incarnation || replacement.retiredAt || !['RESERVED','ACTIVE'].includes(replacement.state))) throw restartConflict();
  if (requireActive && replacement?.state !== 'ACTIVE') throw restartConflict();
  // An admitted replacement changes everStarted to true; empty prior history is then
  // legitimate only for a first tracked explicit start that already reserved this replacement.
  if (!prior.length && (job.retirementAttemptId || (!replacement && row.everStarted !== false))) throw restartConflict();
  if ((prior.length || replacement) && row.everStarted !== true) throw restartConflict();
  return replacement;
}
