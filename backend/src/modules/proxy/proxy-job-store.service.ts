import { ProxyResolverService } from './proxy-resolver.service';
import { isRestartAction, requireRestartClaim, requireRestartLineage, restartConflict, type ProxyRestartAdmission } from './proxy-restart-admission';
import { SessionRuntimeAttempt } from './entities/session-runtime-attempt.entity';
import { SessionRuntimeAttemptService } from './session-runtime-attempt.service';
import { Injectable, ConflictException, Optional, BadRequestException, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash, randomUUID } from 'node:crypto';
import { DateTransformer } from '../../common/transformers/date.transformer';
import { DataSource, EntityManager, IsNull, MoreThan } from 'typeorm';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { ProxyReconfigurationJob } from './entities/proxy-reconfiguration-job.entity';
import { withProxyMutationTransaction } from './proxy-allocation-lock';
import { proxyFailure } from './proxy-registry.service';
import { refreshProxyOperation } from './proxy-operation.service';
import { safeProxyErrorCode } from './dto/proxy-response.dto';
import { canCompleteNeverStartedStop, isSupportedRetirementAttemptId } from './domain/proxy-retirement-policy';

const MAX_ATTEMPTS = 5;
// No reset of cumulative attempts: each explicit retry buys at most one extra claim.
const MAX_TOTAL_ATTEMPTS = 8;
const RETRY_REQUESTED = 'PROXY_RETRY_REQUESTED';
const LEASE_MS = 60_000;
export interface ProxyJobLease { jobId: string; token: string; owner: string; generation: number; version: number; ownerClaimedAt?: number | null; incarnation?: string; }

/** Persist job leases and STOP completion under the shared proxy transaction lock. */
@Injectable()
export class ProxyJobStoreService {
  constructor(@InjectDataSource('data') private readonly source: DataSource,
    @Optional() private readonly attempts?: SessionRuntimeAttemptService,
    @Optional() private readonly resolver?: ProxyResolverService) {}
  private load(manager: EntityManager,id: string) {
    return manager.getRepository(ProxyReconfigurationJob).createQueryBuilder('job')
      .addSelect('job.leaseToken').where('job.id = :id',{id}).getOne();
  }
  private async currentOwner(manager: EntityManager,job: ProxyReconfigurationJob,owner: string,now: Date): Promise<Session | null> {
    const row = await manager.getRepository(Session).findOneBy({id:job.sessionId});
    return !!row && row.nodeId === owner && !!row.leaseExpiresAt && row.leaseExpiresAt > now &&
      (!job.retirementOwnerId || job.retirementOwnerId === owner) &&
      row.lifecycleGeneration === job.desiredLifecycleGeneration && row.proxyConfigVersion === job.desiredProxyConfigVersion
      ? row : null;
  }
  async claim(id: string,owner: string): Promise<ProxyJobLease|null> {
    if (!owner || owner.length>190) return null;
    try { return await withProxyMutationTransaction(this.source,async manager=>{
      const job = await this.load(manager,id); const now = new Date();
      if (!job || !['PENDING','RUNNING'].includes(job.status) ||
        (job.status==='RUNNING' && (!job.leaseUntil || job.leaseUntil>now)) ||
        (job.nextAttemptAt && job.nextAttemptAt>now)) return null;
      const row = await this.currentOwner(manager,job,owner,now);
      if (!row || (this.attempts && !await this.attempts.belongsToCurrentIncarnation(manager,job.sessionId,owner))) return null;
      const manual = job.status === 'PENDING' && job.lastErrorCode === RETRY_REQUESTED;
      if (job.attempts>=MAX_TOTAL_ATTEMPTS || (job.attempts>=MAX_ATTEMPTS && !manual)) {
        await this.write(manager,job,{status:'FAILED',lastErrorCode:'RETIREMENT_UNVERIFIED',leaseOwner:null,leaseToken:null,leaseUntil:null,nextAttemptAt:null,completedAt:now});
        return null;
      }
      const token=randomUUID();
      await this.write(manager,job,{status:'RUNNING',attempts:job.attempts+1,leaseOwner:owner,leaseToken:token,leaseUntil:new Date(now.getTime()+LEASE_MS),nextAttemptAt:null,completedAt:null});
      return {jobId:id,token,owner,generation:job.desiredLifecycleGeneration,version:job.desiredProxyConfigVersion,
        ownerClaimedAt:row.claimedAt?.getTime() ?? null,incarnation:this.attempts?.incarnation};
    }); } catch(error) { return proxyFailure(error); }
  }

  private async requireLease(manager: EntityManager, lease: ProxyJobLease) {
    const job = await this.load(manager, lease.jobId);
    const now = new Date();
    if (!job || job.status !== 'RUNNING' ||
      job.leaseToken !== lease.token || job.leaseOwner !== lease.owner || !job.leaseUntil || job.leaseUntil <= now ||
      job.desiredLifecycleGeneration !== lease.generation || job.desiredProxyConfigVersion !== lease.version) {
      throw new ConflictException({code:'PROXY_JOB_LEASE_LOST'});
    }
    const row = await this.currentOwner(manager, job, lease.owner, now);
    if (!row || (lease.ownerClaimedAt !== undefined && lease.ownerClaimedAt !== (row.claimedAt?.getTime() ?? null)) ||
      (this.attempts && (lease.incarnation !== this.attempts.incarnation ||
        !await this.attempts.belongsToCurrentIncarnation(manager,job.sessionId,lease.owner)))) {
      throw new ConflictException({code:'PROXY_JOB_LEASE_LOST'});
    }
    return { job, row, now };
  }

  private async requireLiveStop(manager: EntityManager, lease: ProxyJobLease, sessionId: string) {
    const claim = await this.requireLease(manager, lease);
    const { job, row } = claim;
    if (job.sessionId !== sessionId || !['KEEP_STOPPED', 'STOP_ONLY'].includes(job.action) ||
      !job.retirementRequired || job.retirementVerifiedAt || row.lifecycleIntent !== 'STOP' || row.everStarted !== true) {
      throw new ConflictException({code:'RETIREMENT_UNVERIFIED'});
    }
    return claim;
  }

  /** Pin the local runtime identity before the worker may perform any runtime I/O. */
  async bindLiveStop(lease: ProxyJobLease, sessionId: string, attemptId: string): Promise<void> {
    if (!isSupportedRetirementAttemptId(attemptId)) {
      throw new ConflictException({code:'RETIREMENT_UNVERIFIED'});
    }
    try { await withProxyMutationTransaction(this.source, async manager => {
      const { job } = await this.requireLiveStop(manager, lease, sessionId);
      if (job.retirementAttemptId && job.retirementAttemptId !== attemptId) {
        throw new ConflictException({code:'RETIREMENT_UNVERIFIED'});
      }
      if (job.retirementAttemptId === attemptId && job.retirementOwnerId === lease.owner) return;
      await this.write(manager, job, {retirementOwnerId:lease.owner, retirementAttemptId:attemptId});
    }); } catch(error) { return proxyFailure(error); }
  }

  /** Commit the proven STOP under the same claim that bound the exact attempt. */
  async completeLiveStop(lease: ProxyJobLease, sessionId: string, attemptId: string) {
    try { return await withProxyMutationTransaction(this.source, async manager => {
      const { job, row, now } = await this.requireLiveStop(manager, lease, sessionId);
      if (job.retirementAttemptId !== attemptId || job.retirementOwnerId !== lease.owner ||
          (this.attempts && await this.attempts.hasHistory(manager,sessionId) &&
           (!await this.attempts.hasVerifiedReference(manager,sessionId,lease.owner,attemptId) ||
            !await this.attempts.hasDurableStopProof(manager,row,job)))) {
        throw new ConflictException({code:'RETIREMENT_UNVERIFIED'});
      }
      const result = await manager.update(Session, {id:sessionId, nodeId:lease.owner,
        claimedAt:row.claimedAt ?? IsNull(), leaseExpiresAt:MoreThan(now), everStarted:true,
        lifecycleIntent:'STOP', lifecycleGeneration:lease.generation, proxyConfigVersion:lease.version},
      {status:SessionStatus.DISCONNECTED});
      if (result.affected !== 1) throw new ConflictException({code:'PROXY_JOB_LEASE_LOST'});
      return await this.write(manager, job, {status:'SUCCEEDED', retirementVerifiedAt:now, completedAt:now, lastErrorCode:null,
        leaseOwner:null, leaseToken:null, leaseUntil:null, nextAttemptAt:null});
    }); } catch(error) { return proxyFailure(error); }
  }
  /** Pin a tracked predecessor, never a replacement at the desired generation. */
  async bindRestartPredecessor(lease: ProxyJobLease, sessionId: string, runtimeAttemptId: string, reference: string): Promise<void> {
    if (!this.attempts || !isSupportedRetirementAttemptId(reference)) throw restartConflict();
    const incarnation = this.attempts.incarnation;
    try { await withProxyMutationTransaction(this.source, async manager => {
      const {row} = await this.requireLease(manager,lease);
      if (row.id !== sessionId || row.everStarted !== true) throw restartConflict();
      const job = await requireRestartClaim(manager,row,lease,incarnation);
      const history = await manager.getRepository(SessionRuntimeAttempt).findBy({sessionId});
      const predecessor = history.find(a => a.id === runtimeAttemptId);
      if (!predecessor || predecessor.ownerId !== lease.owner || predecessor.incarnation !== incarnation ||
          predecessor.lifecycleGeneration >= lease.generation || predecessor.proxyConfigVersion > lease.version ||
          history.some(a => a.lifecycleGeneration >= lease.generation || (a.id !== runtimeAttemptId && !a.retiredAt)) ||
          (predecessor.retirementReference && predecessor.retirementReference !== reference) ||
          (job.retirementAttemptId && job.retirementAttemptId !== reference) ||
          !reference.startsWith(`${predecessor.runtimeKind}:`) ||
          (predecessor.runtimeKind === 'baileys' && reference !== `baileys:${runtimeAttemptId}`)) throw restartConflict();
      await this.write(manager,job,{retirementOwnerId:lease.owner,retirementAttemptId:reference});
    }); } catch(error) { return proxyFailure(error); }
  }

  /** Predecessor proof is committed in the attempt ledger. Keep the job's launch fence
   * until the exact replacement is ACTIVE. No ordinary Start may use this authorization. */
  async prepareRestart(lease: ProxyJobLease, sessionId: string): Promise<ProxyRestartAdmission> {
    if (!this.attempts?.enabled || !this.resolver) throw restartConflict();
    const incarnation = this.attempts.incarnation;
    const resolver = this.resolver;
    try { return await withProxyMutationTransaction(this.source, async manager => {
      const {row} = await this.requireLease(manager,lease);
      if (row.id !== sessionId) throw restartConflict();
      const job = await requireRestartClaim(manager,row,lease,incarnation);
      await requireRestartLineage(manager,row,job);
      await resolver.validateRestartNetwork(manager,row);
      if ((await manager.update(Session,{id:row.id,nodeId:lease.owner,claimedAt:row.claimedAt!,leaseExpiresAt:MoreThan(new Date()),
        lifecycleIntent:row.lifecycleIntent,lifecycleGeneration:lease.generation,proxyConfigVersion:lease.version},
      {lifecycleIntent:'RUN',status:SessionStatus.DISCONNECTED})).affected !== 1) throw restartConflict();
      return Object.freeze({lease:Object.freeze({...lease}),replacementId:randomUUID()});
    }); } catch(error) { return proxyFailure(error); }
  }

  /** Only the exact current active ledger reservation can finish a restart. READY is separate. */
  async completeRestart(admission: ProxyRestartAdmission, sessionId: string) {
    if (!this.attempts || !this.resolver) throw restartConflict();
    const incarnation = this.attempts.incarnation;
    const resolver = this.resolver;
    const {lease,replacementId} = admission;
    try { return await withProxyMutationTransaction(this.source, async manager => {
      const {row,now} = await this.requireLease(manager,lease);
      if (row.id !== sessionId || row.lifecycleIntent !== 'RUN') throw restartConflict();
      const job = await requireRestartClaim(manager,row,lease,incarnation);
      const replacement = await requireRestartLineage(manager,row,job,replacementId,true,incarnation);
      const context = await resolver.validateRestartNetwork(manager,row);
      if (!replacement || replacement.providerFingerprint !== createHash('sha256').update(context.runtime.key).digest('hex')) throw restartConflict();
      return this.write(manager,job,{status:'SUCCEEDED',retirementVerifiedAt:now,completedAt:now,lastErrorCode:null,
        leaseOwner:null,leaseToken:null,leaseUntil:null,nextAttemptAt:null});
    }); } catch(error) { return proxyFailure(error); }
  }

  async retry(lease: ProxyJobLease,errorCode: unknown): Promise<void> {
    try { await withProxyMutationTransaction(this.source,async manager=>{
      const { job, now } = await this.requireLease(manager, lease);
      const failed=job.attempts>=MAX_ATTEMPTS;
      await this.write(manager,job,{status:failed?'FAILED':'PENDING',lastErrorCode:safeProxyErrorCode(errorCode)??'UNKNOWN_PROXY_ERROR',
        leaseOwner:null,leaseToken:null,leaseUntil:null,nextAttemptAt:failed?null:new Date(now.getTime()+Math.min(60_000,1000*2**job.attempts)),completedAt:failed?now:null});
    }); } catch(error) { return proxyFailure(error); }
  }
  /** DB-only proof: never admitted, or an entirely retired tracked lineage. No runtime I/O. */
  async completeNeverStartedStop(id: string) {
    try { return await withProxyMutationTransaction(this.source, async manager => {
      const job = await this.load(manager,id);
      if (!job || job.leaseToken !== null || (job.nextAttemptAt && job.nextAttemptAt > new Date())) return null;
      const row = await manager.getRepository(Session).findOneBy({id:job.sessionId});
      if (!row) return null;
      const retiredLineage = row.everStarted === true && !!this.attempts && await this.attempts.hasDurableStopProof(manager,row,job);
      if (!canCompleteNeverStartedStop(row,job,retiredLineage) || await this.attempts?.hasOpen(manager,row.id) ||
          (row.everStarted === false && await this.attempts?.hasHistory(manager,row.id))) return null;
      const result = await manager.update(Session, {id:row.id, everStarted:row.everStarted!, nodeId:IsNull(),
        claimedAt:IsNull(), leaseExpiresAt:IsNull(), lifecycleIntent:'STOP', lifecycleGeneration:job.desiredLifecycleGeneration,
        proxyConfigVersion:job.desiredProxyConfigVersion, status:row.status}, {status:SessionStatus.DISCONNECTED});
      if(result.affected!==1) throw new ConflictException({code:'LIFECYCLE_BUSY'});
      const now=new Date();
      const completedOperation = await this.write(manager,job,{status:'SUCCEEDED',retirementVerifiedAt:now,completedAt:now,lastErrorCode:null,
        leaseOwner:null,leaseToken:null,leaseUntil:null,nextAttemptAt:null});
      return { completedOperation };
    }); } catch(error) { return proxyFailure(error); }
  }

  private ownerInactive(row: Session, now: Date): boolean {
    return row.nodeId === null ? row.claimedAt === null && row.leaseExpiresAt === null :
      !!row.claimedAt && !!row.leaseExpiresAt && row.leaseExpiresAt <= now;
  }

  /** Complete an already-proven STOP without claiming another runtime attempt.
   * localOwner is supplied only by the worker after excluding local runtime/command activity.
   * A live foreign lease is never cleared. An expired lease alone proves nothing. */
  async recoverVerifiedStop(id: string, localOwner?: string) {
    if (!this.attempts) return null;
    const attempts = this.attempts;
    try { return await withProxyMutationTransaction(this.source,async manager => {
      const job = await this.load(manager,id); const now = new Date();
      if (!job || !['KEEP_STOPPED','STOP_ONLY'].includes(job.action) || !job.retirementRequired || job.retirementVerifiedAt ||
          (job.nextAttemptAt && job.nextAttemptAt > now) ||
          !(job.status === 'PENDING' && !job.leaseOwner && !job.leaseToken && !job.leaseUntil ||
            job.status === 'RUNNING' && !!job.leaseOwner && !!job.leaseToken && !!job.leaseUntil && job.leaseUntil <= now)) return null;
      const row = await manager.getRepository(Session).findOneBy({id:job.sessionId});
      if (!row || row.lifecycleIntent !== 'STOP' || row.lifecycleGeneration !== job.desiredLifecycleGeneration ||
          row.proxyConfigVersion !== job.desiredProxyConfigVersion) return null;
      const inactive = this.ownerInactive(row,now);
      const locallyOwned = !!localOwner && !!await this.currentOwner(manager,job,localOwner,now) &&
        await attempts.belongsToCurrentIncarnation(manager,row.id,localOwner);
      if (!inactive && !locallyOwned) return null;
      if (!await this.hasIdleStopProof(manager,row,job)) return null;
      const result = await manager.update(Session,{id:row.id,everStarted:row.everStarted!,status:row.status,
        nodeId:row.nodeId ?? IsNull(),claimedAt:row.claimedAt ?? IsNull(),leaseExpiresAt:row.leaseExpiresAt ?? IsNull(),
        lifecycleIntent:'STOP',lifecycleGeneration:job.desiredLifecycleGeneration,proxyConfigVersion:job.desiredProxyConfigVersion},
        inactive ? {status:SessionStatus.DISCONNECTED,nodeId:null,claimedAt:null,leaseExpiresAt:null,nodeUrl:null} :
          {status:SessionStatus.DISCONNECTED});
      if (result.affected !== 1) throw new ConflictException({code:'LIFECYCLE_BUSY'});
      const completedOperation = await this.write(manager,job,{status:'SUCCEEDED',retirementVerifiedAt:now,completedAt:now,
        lastErrorCode:null,leaseOwner:null,leaseToken:null,leaseUntil:null,nextAttemptAt:null});
      return {completedOperation};
    }); } catch(error) { return proxyFailure(error); }
  }

  private async hasIdleStopProof(manager: EntityManager, row: Session, job: ProxyReconfigurationJob): Promise<boolean> {
    if (!this.attempts || row.lifecycleIntent !== 'STOP' || row.lifecycleGeneration !== job.desiredLifecycleGeneration ||
        row.proxyConfigVersion !== job.desiredProxyConfigVersion || row.id !== job.sessionId) return false;
    if (row.everStarted === false) {
      return [SessionStatus.CREATED,SessionStatus.DISCONNECTED].includes(row.status) &&
        !job.retirementAttemptId && (!job.retirementOwnerId || job.retirementOwnerId === row.nodeId) &&
        !await this.attempts.hasHistory(manager,row.id);
    }
    return this.attempts.hasDurableStopProof(manager,row,job);
  }

  /** An operator may request another bounded attempt, but cannot supply termination proof.
   * expectedAttempts is an optimistic replay fence; a retry never resets the total. */
  async requeueFailed(operationId: string,sessionId: string,expectedAttempts: number,localOwner?: string): Promise<boolean> {
    if (!Number.isSafeInteger(expectedAttempts) || expectedAttempts < 0 || expectedAttempts > MAX_TOTAL_ATTEMPTS)
      throw new BadRequestException({code:'PROXY_RETRY_INVALID'});
    try { return await withProxyMutationTransaction(this.source,async manager => {
      const found = await manager.getRepository(ProxyReconfigurationJob).findOneBy({operationId,sessionId});
      const job = found && await this.load(manager,found.id); const now = new Date();
      if (!job) throw new NotFoundException({code:'PROXY_JOB_NOT_FOUND'});
      // Replays after the requeue or its subsequent claim do not consume another attempt.
      if (job.attempts > expectedAttempts || (job.attempts === expectedAttempts && job.status === 'PENDING' && job.lastErrorCode === RETRY_REQUESTED)) return false;
      if (job.attempts !== expectedAttempts || job.status !== 'FAILED' || !job.retirementRequired || job.retirementVerifiedAt ||
          job.leaseOwner || job.leaseToken || job.leaseUntil || (!['KEEP_STOPPED','STOP_ONLY'].includes(job.action) && !isRestartAction(job.action)))
        throw new ConflictException({code:'PROXY_RETRY_NOT_AVAILABLE'});
      const row = await manager.getRepository(Session).findOneBy({id:sessionId});
      if (!row || row.lifecycleGeneration !== job.desiredLifecycleGeneration ||
          row.proxyConfigVersion !== job.desiredProxyConfigVersion) throw new ConflictException({code:'LIFECYCLE_BUSY'});
      const locallyOwned = !!localOwner && !!await this.currentOwner(manager,job,localOwner,now) &&
        (!this.attempts || await this.attempts.belongsToCurrentIncarnation(manager,sessionId,localOwner));
      if (isRestartAction(job.action)) {
        // Only retry pre-admission work from a proven locally owned, entirely retired lineage.
        // A failed or lost replacement is not re-admitted by this endpoint.
        if (!this.attempts?.enabled || !this.resolver || !locallyOwned || !row.claimedAt || job.reason === 'PROXY_DELETE' ||
            (job.action === 'RESTART_IF_RUNNING' && row.lifecycleIntent !== 'RUN') ||
            !['RUN','STOP','UNSPECIFIED'].includes(row.lifecycleIntent)) throw restartConflict();
        if (job.attempts >= MAX_TOTAL_ATTEMPTS) throw new ConflictException({code:'PROXY_RETRY_LIMIT'});
        await requireRestartLineage(manager,row,job);
        await this.write(manager,job,{status:'PENDING',lastErrorCode:RETRY_REQUESTED,nextAttemptAt:null,completedAt:null});
        return true;
      }
      if (row.lifecycleIntent !== 'STOP') throw new ConflictException({code:'LIFECYCLE_BUSY'});
      const durable = (this.ownerInactive(row,now) || locallyOwned) && await this.hasIdleStopProof(manager,row,job);
      // The budget limits runtime claims, not replay of already committed proof.
      if (job.attempts >= MAX_TOTAL_ATTEMPTS && !durable) throw new ConflictException({code:'PROXY_RETRY_LIMIT'});
      if (!locallyOwned && !durable) throw new ConflictException({code:'RETIREMENT_UNVERIFIED'});
      await this.write(manager,job,{status:'PENDING',lastErrorCode:RETRY_REQUESTED,nextAttemptAt:null,completedAt:null});
      return true;
    }); } catch(error) { return proxyFailure(error); }
  }

  /** Poll only due rows that this process may examine. Never take over expired foreign owners. */
  async due(owner: string, limit=25, afterId?: string): Promise<ProxyReconfigurationJob[]> {
    const now = new Date();
    const timestamp = DateTransformer.to(now);
    const ownerlessEvidence = this.attempts
      ? `(session.everStarted = :never OR (session.everStarted = :started AND EXISTS (SELECT 1 FROM "session_runtime_attempts" a WHERE a."sessionId" = session.id AND a."retiredAt" IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM "session_runtime_attempts" a WHERE a."sessionId" = session.id AND a."retiredAt" IS NULL)))`
      : 'session.everStarted = :never';
    const recoveredEvidence = this.attempts ? ` OR ((session.nodeId IS NULL AND session.claimedAt IS NULL AND session.leaseExpiresAt IS NULL OR session.nodeId IS NOT NULL AND session.claimedAt IS NOT NULL AND session.leaseExpiresAt <= :now) AND session.lifecycleIntent = :stop AND job.retirementRequired = :required AND job.retirementVerifiedAt IS NULL AND job.action IN (:...actions) AND ((session.everStarted = :started AND EXISTS (SELECT 1 FROM "session_runtime_attempts" a WHERE a."sessionId" = session.id AND a."retiredAt" IS NOT NULL AND (job.retirementAttemptId IS NULL OR a."retirementReference" = job.retirementAttemptId) AND (job.retirementOwnerId IS NULL OR a."ownerId" = job.retirementOwnerId)) AND NOT EXISTS (SELECT 1 FROM "session_runtime_attempts" a WHERE a."sessionId" = session.id AND a."retiredAt" IS NULL)) OR (session.everStarted = :never AND session.status IN (:...stoppedStatuses) AND job.retirementAttemptId IS NULL AND (job.retirementOwnerId IS NULL OR job.retirementOwnerId = session.nodeId) AND NOT EXISTS (SELECT 1 FROM "session_runtime_attempts" a WHERE a."sessionId" = session.id))))` : '';
    const query = this.source.getRepository(ProxyReconfigurationJob).createQueryBuilder('job')
      .innerJoin(Session,'session','session.id = job.sessionId')
      .where("(job.status = 'PENDING' OR (job.status = 'RUNNING' AND job.leaseUntil <= :now))",{now:timestamp})
      .andWhere('(job.nextAttemptAt IS NULL OR job.nextAttemptAt <= :now)',{now:timestamp})
      .andWhere(`((session.nodeId = :owner AND session.leaseExpiresAt > :now AND (job.retirementOwnerId IS NULL OR job.retirementOwnerId = :owner)) OR (session.nodeId IS NULL AND session.leaseExpiresAt IS NULL AND session.claimedAt IS NULL AND ${ownerlessEvidence} AND session.lifecycleIntent = :stop AND session.status IN (:...stoppedStatuses) AND job.retirementOwnerId IS NULL AND job.retirementAttemptId IS NULL AND job.leaseOwner IS NULL AND job.leaseUntil IS NULL AND job.retirementRequired = :required AND job.retirementVerifiedAt IS NULL AND job.status = :pending AND job.action IN (:...actions))${recoveredEvidence})`,
        {owner,now:timestamp,never:false,started:true,stop:'STOP',stoppedStatuses:['created','disconnected'],required:true,pending:'PENDING',actions:['KEEP_STOPPED','STOP_ONLY']})
      .andWhere('session.lifecycleGeneration = job.desiredLifecycleGeneration AND session.proxyConfigVersion = job.desiredProxyConfigVersion');
    // Filter before LIMIT so deferred replacements cannot crowd out STOP work.
    if (!this.attempts?.enabled) query.andWhere('job.action IN (:...actions)');
    // Keyset pagination stays stable as earlier jobs complete or leave the due set.
    if (afterId) query.andWhere('job.id > :afterId', {afterId});
    return query.orderBy('job.id','ASC').take(Math.max(1,Math.min(100,limit))).getMany();
  }

  /** Renew only the exact current claim; never revive an expired token. */
  async renew(lease: ProxyJobLease): Promise<void> {
    try { await withProxyMutationTransaction(this.source, async manager => {
      const { job, now } = await this.requireLease(manager, lease);
      await this.write(manager,job,{leaseUntil:new Date(now.getTime()+LEASE_MS)});
    }); } catch(error) { return proxyFailure(error); }
  }

  private async write(manager: EntityManager,job: ProxyReconfigurationJob,patch: Partial<ProxyReconfigurationJob>) {
    const result=await manager.update(ProxyReconfigurationJob,{id:job.id,status:job.status,attempts:job.attempts,
      desiredLifecycleGeneration:job.desiredLifecycleGeneration,desiredProxyConfigVersion:job.desiredProxyConfigVersion,
      leaseToken:job.leaseToken??IsNull()},patch);
    if(result.affected!==1) throw new ConflictException({code:'PROXY_JOB_LEASE_LOST'});
    return refreshProxyOperation(manager,job.operationId);
  }
}
