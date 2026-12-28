import { ConflictException, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager, IsNull, Not } from 'typeorm';
import { Session, SessionStatus } from './entities/session.entity';
import { SessionRuntimeAttempt } from '../proxy/entities/session-runtime-attempt.entity';
import { ProxyReconfigurationJob } from '../proxy/entities/proxy-reconfiguration-job.entity';
import { hasUnfinishedProxyDeletion } from '../proxy/proxy-operation.service';
import { assertProxyMutationTransaction, withProxyMutationTransaction } from '../proxy/proxy-allocation-lock';
import { hasSafeCrashLineage } from './session-crash-recovery';
import { isSafeSessionName } from '../../common/utils/path-safety';

const denied = (code = 'SESSION_DELETION_FENCED') => new ConflictException({code});
/** Reserved namespace: a non-expiring credential purge reservation, NOT a runtime lease.
 * Reuse the existing ownership columns so every strict admission/restore check already sees
 * an occupied row. Never convert this reservation into a lease or recover it by time alone. */
export class DurableSessionDeletion {
  private readonly reservation: string;
  constructor(
    private readonly source: DataSource,
    private readonly owner: string,
    private readonly offlineOnly = false,
    private readonly allowPriorLocalIncarnation = false,
  ) {
    if (!/^runtime:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(owner)) throw denied();
    this.reservation = `purge:${owner.slice(8)}`;
  }
  private async assertSafe(manager: EntityManager, row: Session): Promise<void> {
    assertProxyMutationTransaction(manager);
    if (!isSafeSessionName(row.name) || ![SessionStatus.CREATED,SessionStatus.DISCONNECTED].includes(row.status) ||
        !['STOP','RUN','UNSPECIFIED'].includes(row.lifecycleIntent)) throw denied();
    // A non-ledger installation may retire only assignments with no runtime history.
    // Recheck inside both reservation and removal transactions, including retries.
    if (this.offlineOnly && (row.everStarted !== false || row.assignedProxyId == null ||
        !['UNSPECIFIED','STOP'].includes(row.lifecycleIntent))) throw denied('PROXY_RETIREMENT_NOT_READY');
    const jobs = await manager.getRepository(ProxyReconfigurationJob).findBy({sessionId:row.id});
    if (jobs.some(j => !['SUCCEEDED','SUPERSEDED'].includes(j.status) || j.leaseOwner != null || j.leaseUntil != null ||
        ((j.retirementRequired || j.action === 'STOP_ONLY') && !j.retirementVerifiedAt)) ||
        await manager.getRepository(ProxyReconfigurationJob).existsBy({sessionId:row.id,leaseToken:Not(IsNull())}) ||
        await hasUnfinishedProxyDeletion(manager,row.id)) throw denied('PROXY_RETIREMENT_PENDING');
    const history = await manager.getRepository(SessionRuntimeAttempt).findBy({sessionId:row.id});
    if (!hasSafeCrashLineage(row,history)) throw denied('RUNTIME_ATTEMPT_UNVERIFIED');
    // The current factory can only certify its local credential roots. Prior incarnation
    // history is allowed only when single-node local recovery verified no browser runs
    // and every historical attempt is already RETIRED (checked by hasSafeCrashLineage above).
    if (!this.allowPriorLocalIncarnation && history.some(a => a.ownerId !== this.owner || a.incarnation !== this.owner.slice(8)))
      throw denied('SESSION_CREDENTIAL_LOCATION_UNVERIFIED');
  }
  private matches(row: Session): boolean {
    return row.nodeId === this.reservation && row.claimedAt === null && row.leaseExpiresAt === null &&
      row.nodeUrl === null && row.lifecycleIntent === 'STOP';
  }
  async reserve(id: string, name: string): Promise<Session> {
    return withProxyMutationTransaction(this.source, async manager => {
      const row = await manager.getRepository(Session).findOneBy({id});
      if (!row) throw new NotFoundException({code:'SESSION_NOT_FOUND'});
      if (row.name !== name) throw denied();
      if (this.matches(row)) { await this.assertSafe(manager,row); return row; }
      if (row.nodeId !== null || row.claimedAt !== null || row.leaseExpiresAt !== null || row.nodeUrl !== null) throw denied();
      await this.assertSafe(manager,row);
      if (row.lifecycleGeneration >= 2147483647) throw denied('PROXY_GENERATION_INVALID');
      const patch = {nodeId:this.reservation, lifecycleIntent:'STOP' as const, lifecycleGeneration:row.lifecycleGeneration+1};
      const result = await manager.update(Session,{id,name,nodeId:IsNull(),claimedAt:IsNull(),leaseExpiresAt:IsNull(),nodeUrl:IsNull(),
        lifecycleIntent:row.lifecycleIntent,lifecycleGeneration:row.lifecycleGeneration,proxyConfigVersion:row.proxyConfigVersion,
        status:row.status,everStarted:row.everStarted!},patch);
      if (result.affected !== 1) throw denied();
      return Object.assign(row,patch);
    });
  }
  async assertCurrent(manager: EntityManager, expected: Session): Promise<Session> {
    assertProxyMutationTransaction(manager);
    const row = await manager.getRepository(Session).findOneBy({id:expected.id});
    if (!row || !this.matches(row) || row.name !== expected.name || row.assignedProxyId !== expected.assignedProxyId ||
        row.lifecycleGeneration !== expected.lifecycleGeneration || row.proxyConfigVersion !== expected.proxyConfigVersion ||
        row.everStarted !== expected.everStarted || row.status !== expected.status) throw denied();
    await this.assertSafe(manager,row);
    return row;
  }
}
