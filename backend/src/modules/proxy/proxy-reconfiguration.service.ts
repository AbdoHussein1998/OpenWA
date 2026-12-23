import { allowUnverifiedLocalProxy } from './proxy-configuration.policy';
import { requireRecentProxyTest } from './proxy-test-policy';
import { isDeletionReservation } from '../session/session-deletion-reservation';
import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash, randomUUID } from 'node:crypto';
import { DataSource, EntityManager, In, IsNull } from 'typeorm';
import { isUUID } from 'class-validator';
import { SessionRuntimeAttempt } from './entities/session-runtime-attempt.entity';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { Proxy } from './entities/proxy.entity';
import { ProxyOperation } from './entities/proxy-operation.entity';
import { ProxyReconfigurationJob } from './entities/proxy-reconfiguration-job.entity';
import { ProxyOperationResponseDto } from './dto/proxy-response.dto';
import { MAX_PROXY_ASSIGNMENT_BATCH, type ProxyStartPolicy, type UpdateProxyDto } from './dto/proxy-request.dto';
import { assertProxyCapacity, MAX_PROXY_CAPACITY, planProxyDeletionForSession, ProxyResolutionError, type ProxyJobAction, type ProxyOperationType } from './domain/proxy-policy';
import { assertProxyMutationTransaction, withProxyMutationTransaction } from './proxy-allocation-lock';
import { ProxyAllocationContextService, type ProxyAllocationContext } from './proxy-allocation-context.service';
import { assertMutable, proxyFailure, ProxyRegistryService } from './proxy-registry.service';
import { hasUnfinishedProxyDeletion, refreshProxyOperation } from './proxy-operation.service';
import { hasSafeCrashLineage } from '../session/session-crash-recovery';

export interface AssignmentCommand {
  /** Server-selected mode for ownerless sessions with no admitted runtime. */
  offline?: boolean;
  actorId: string;
  scope: 'bulk' | 'single' | 'deploy';
  sessionIds: readonly string[];
  proxyId: string | null;
  startPolicy?: ProxyStartPolicy;
  idempotencyKey?: string;
  capacity?: number;
}
export interface ReconfigurationResult { response: ProxyOperationResponseDto; replayed: boolean; }
const conflict = (code: string) => new ConflictException({ code });
const invalid = (code: string) => new BadRequestException({ code });
function next(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value >= MAX_PROXY_CAPACITY) throw conflict('PROXY_GENERATION_INVALID');
  return value + 1;
}
function legacy(row: Session): boolean { return row.proxyUrl != null || row.proxyType != null || row.legacyProxySecretRequired; }
function actionFor(row: Session, start: ProxyStartPolicy): ProxyJobAction {
  // Durable RUN wins over a transient DISCONNECTED status (including reconnect backoff).
  if (row.lifecycleIntent === 'RUN') return 'RESTART_IF_RUNNING';
  if (start === 'start') return 'START_IF_AUTHORIZED';
  return 'KEEP_STOPPED';
}
function key(value: string | undefined): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(value)) throw invalid('PROXY_IDEMPOTENCY_KEY_INVALID');
  return value;
}
function actor(value: string): void {
  if (typeof value !== 'string' || !value || value.length > 190) throw invalid('PROXY_ACTOR_INVALID');
}

/** Phase 8 desired-state transaction. Not a public activation switch or runtime worker. */
@Injectable()
export class ProxyReconfigurationService {
  constructor(@InjectDataSource('data') private readonly source: DataSource,
    private readonly registry: ProxyRegistryService, private readonly contexts: ProxyAllocationContextService) {}

  async deleteProxy(id: string, actorId: string, authorizeBound?: () => void): Promise<ReconfigurationResult> {
    actor(actorId);
    if (!isUUID(id)) throw invalid('PROXY_SELECTION_INVALID');
    id = id.toLowerCase();
    const release = this.contexts.reserve();
    try {
      return await withProxyMutationTransaction(this.source, async manager => {
        const operation = await manager.getRepository(ProxyOperation).findOneBy({proxyId:id,type:'PROXY_DELETE'});
        if (operation) {
          const jobs = await manager.getRepository(ProxyReconfigurationJob).findBy({operationId:operation.id});
          return {response:ProxyOperationResponseDto.fromEntity(operation,jobs),replayed:true};
        }

        const proxy = await this.registry.load(manager,id);
        assertMutable(proxy);
        const updated = await manager.update(Proxy,{id,status:proxy.status},{status:'DELETING'});
        if (updated.affected !== 1) throw conflict('LIFECYCLE_BUSY');

        const rows = await manager.getRepository(Session).find({where:{assignedProxyId:id},order:{id:'ASC'}});
        if (rows.length) authorizeBound?.();
        else if (await manager.getRepository(ProxyOperation).createQueryBuilder('op')
          .innerJoin(ProxyReconfigurationJob,'job','job.operationId = op.id')
          .where('op.proxyId = :id',{id})
          .andWhere('(job.status IN (:...pending) OR (job.retirementRequired = :required AND job.retirementVerifiedAt IS NULL))',
            {pending:['PENDING','RUNNING'],required:true}).getCount()) {
          throw conflict('LIFECYCLE_BUSY');
        }
        const result = await this.persist(manager,rows,id,'preserve','PROXY_DELETE',actorId,`DELETE:proxy:${id}`,null,null,false);
        if (!rows.length) {
          await refreshProxyOperation(manager,result.response.id);
          result.response.status = 'COMPLETED';
        }
        return result;
      });
    } catch (error) {
      if (error instanceof ProxyResolutionError && error.code === 'PROXY_GENERATION_INVALID') {
        throw conflict('PROXY_GENERATION_INVALID');
      }
      return proxyFailure(error);
    } finally { release(); }
  }

  async assign(command: AssignmentCommand): Promise<ReconfigurationResult> {
    actor(command.actorId);
    if (!['bulk','single','deploy'].includes(command.scope) || !Array.isArray(command.sessionIds) ||
        command.sessionIds.length < 1 || command.sessionIds.length > MAX_PROXY_ASSIGNMENT_BATCH ||
        command.sessionIds.some(id => typeof id !== 'string' || !isUUID(id))) throw invalid('PROXY_SELECTION_INVALID');
    const ids = command.sessionIds.map(id => id.toLowerCase()).sort();
    if (new Set(ids).size !== ids.length || (command.scope === 'single' && ids.length !== 1) ||
        (command.proxyId === null ? command.scope !== 'single' : typeof command.proxyId !== 'string' || !isUUID(command.proxyId))) throw invalid('PROXY_SELECTION_INVALID');
    const target = command.proxyId?.toLowerCase() ?? null;
    const start = command.startPolicy ?? 'preserve';
    if (start !== 'preserve' && start !== 'start') throw invalid('PROXY_SELECTION_INVALID');
    if (command.scope === 'deploy') {
      try { assertProxyCapacity(command.capacity!); } catch { throw invalid('PROXY_CAPACITY_INVALID'); }
    } else if (command.capacity !== undefined) throw invalid('PROXY_SELECTION_INVALID');
    const offline = command.offline === true;
    const unverifiedLocal = offline && allowUnverifiedLocalProxy();
    if (offline && (start !== 'preserve' || command.scope === 'deploy')) throw conflict('PROXY_OFFLINE_ONLY');
    const idem = key(command.idempotencyKey);
    const scope = (offline ? 'offline:' : '') + (command.scope === 'single' ? `PUT:session:${ids[0]}:proxy` : `POST:proxy:${target}:${command.scope}`);
    const hash = createHash('sha256').update(JSON.stringify([target, ids, start, command.capacity ?? null])).digest('hex');
    const release = this.contexts.reserve();
    try { return await withProxyMutationTransaction(this.source, async manager => {
      const existing = await this.replay(manager, command.actorId, scope, idem, hash);
      if (existing) return existing;
      const context = offline ? undefined : this.contexts.capture();
      const rows = await manager.getRepository(Session).find({ where: { id: In(ids) }, order: { id: 'ASC' } });
      if (rows.length !== ids.length) throw new NotFoundException({ code: 'SESSION_NOT_FOUND' });
      if (rows.some(row => isDeletionReservation(row.nodeId))) throw conflict('SESSION_DELETION_FENCED');
      const trial = rows[0];
      // Allow another deployed proxy after an unpaired trial fails. Never
      // convert a trial to direct routing or reset its launch history.
      const retryTrial = offline && target != null && rows.length === 1 &&
        process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED === 'true' &&
        process.env.PROXY_TRIAL_SESSION_ID === trial.id &&
        trial.everStarted === true && trial.assignedProxyId != null && !legacy(trial) &&
        trial.status === SessionStatus.FAILED && trial.lifecycleIntent === 'RUN' &&
        !trial.phone && !trial.connectedAt && !trial.nodeId && !trial.nodeUrl &&
        !trial.claimedAt && !trial.leaseExpiresAt &&
        hasSafeCrashLineage(trial, await manager.getRepository(SessionRuntimeAttempt).findBy({sessionId:trial.id}));
      if (offline) {
        for (const row of rows) {
          if (legacy(row) || row.nodeId != null || row.nodeUrl != null || row.claimedAt != null || row.leaseExpiresAt != null) {
            throw conflict('PROXY_OFFLINE_ONLY');
          }
          if (unverifiedLocal && target != null) {
            if (![SessionStatus.CREATED, SessionStatus.DISCONNECTED, SessionStatus.FAILED].includes(row.status)) {
              throw conflict('PROXY_OFFLINE_ONLY');
            }
            const history = await manager.getRepository(SessionRuntimeAttempt).findBy({ sessionId: row.id });
            if (history.length > 0 && !hasSafeCrashLineage(row, history)) throw conflict('PROXY_OFFLINE_ONLY');
            continue;
          }
          if (retryTrial && row.id === trial.id) continue;
          if (row.everStarted !== false ||
              ![SessionStatus.CREATED, SessionStatus.DISCONNECTED].includes(row.status) ||
              !['UNSPECIFIED', 'STOP'].includes(row.lifecycleIntent) ||
              await manager.getRepository(SessionRuntimeAttempt).existsBy({ sessionId: row.id })) {
            throw conflict('PROXY_OFFLINE_ONLY');
          }
        }
      }
      // Global transaction lock serializes all participating writers; validate old references too.
      const proxyIds = [...new Set([...rows.map(row => row.assignedProxyId), target].filter((id): id is string => id != null))].sort();
      const proxies = new Map<string, Proxy>();
      for (const id of proxyIds) { const p = await this.registry.load(manager,id,id === target); assertMutable(p); proxies.set(id,p); }
      const changed = rows.filter(row => row.assignedProxyId !== target || legacy(row) || start === 'start');
      let deployPatch: Partial<Proxy> | undefined;
      if (target) {
        const p = proxies.get(target)!;
        const used = await this.registry.count(manager,target);
        if (!Number.isSafeInteger(used) || used < 0) throw new Error('PROXY_COUNT_INVALID');
        let capacity = p.capacity;
        if (command.scope === 'deploy' && p.status === 'SAVED') {
          if (used !== 0 || p.capacity !== null || p.deployedAt !== null) throw new Error('PROXY_RECORD_INVALID');
          capacity = command.capacity!;
          deployPatch = { status: 'DEPLOYED', capacity, deployedAt: new Date() };
        } else {
          if (p.status !== 'DEPLOYED' || !p.deployedAt || capacity === null) throw conflict('PROXY_NOT_DEPLOYED');
          if (command.scope === 'deploy' && capacity !== command.capacity) throw conflict('PROXY_ALREADY_DEPLOYED');
        }
        assertProxyCapacity(capacity!);
        if (used > capacity!) throw new Error('PROXY_COUNT_INVALID');
        if (used + rows.filter(row => row.assignedProxyId !== target).length > capacity!) throw conflict('PROXY_FULL');
        if (changed.length || deployPatch) {
          if (!unverifiedLocal) requireRecentProxyTest(p,offline ? 'reachable' : 'verified');
          const network = this.registry.network(p);
          if (context) this.assertSupported(context, network);
          else if (unverifiedLocal && this.contexts.capture().support(network) === 'unsupported') {
            throw conflict('PROXY_ROUTING_UNSUPPORTED');
          }
        }
      }
      // A same-ID request is not a runtime completion report while earlier work is pending.
      for (const row of rows.filter(row => !changed.includes(row))) await this.assertNoOutstanding(manager,row);
      const type: ProxyOperationType = target === null ? 'ADMIN_UNASSIGN' : changed.some(row => row.assignedProxyId != null || legacy(row)) ? 'ADMIN_REASSIGN' : 'ADMIN_ASSIGN';
      if (deployPatch && (await manager.update(Proxy,{id:target!,status:'SAVED'},deployPatch)).affected !== 1) throw new Error('PROXY_DEPLOYMENT_WRITE_FAILED');
      const result = await this.persist(manager, changed, target, start, type, command.actorId, scope, idem, hash, false, offline);
      if (context) this.contexts.assertCurrent(context);
      return result;
    }); } catch (error) { return proxyFailure(error); } finally { release(); }
  }

  /** Guarded bound-route edit planner: no raw credentials in operation/job records.
   * The controller rejects PATCH idempotency keys; secret-bearing edit replay is not supported.
   */
  async updateBoundRoute(id: string, input: UpdateProxyDto, actorId: string): Promise<ReconfigurationResult | null> {
    actor(actorId);
    if (!isUUID(id)) throw invalid('PROXY_SELECTION_INVALID');
    id = id.toLowerCase();
    const release = this.contexts.reserve();
    try { return await withProxyMutationTransaction(this.source, async manager => {
      const p = await this.registry.load(manager,id,true); assertMutable(p);
      const plan = this.registry.planUpdate(p,input);
      const rows = await manager.getRepository(Session).find({where:{assignedProxyId:id},order:{id:'ASC'}});
      if (!plan.routeChanged || !rows.length) return null; // regular registry path; caller must revalidate under its own lock
      if (p.status !== 'DEPLOYED') throw conflict('PROXY_NOT_DEPLOYED');
      const context = this.contexts.capture();
      this.assertSupported(context, this.registry.network({...p,...plan.patch}));
      if ((await manager.update(Proxy,{id,configRevision:p.configRevision},plan.patch)).affected !== 1) throw new Error('PROXY_UPDATE_WRITE_FAILED');
      const result = await this.persist(manager,rows,id,'preserve','PROXY_UPDATE',actorId,`PATCH:proxy:${id}`,null,null,true);
      this.contexts.assertCurrent(context);
      return result;
    }); } catch (error) { return proxyFailure(error); } finally { release(); }
  }

  private assertSupported(context: ProxyAllocationContext, network: ReturnType<ProxyRegistryService['network']>): void {
    const support = context.support(network);
    if (support === 'unsupported') throw conflict('PROXY_ROUTING_UNSUPPORTED');
    if (support !== 'verified') throw new ServiceUnavailableException({code:'PROXY_ELIGIBILITY_UNCERTAIN'});
  }
  private async replay(manager: EntityManager, actorId: string, endpointScope: string, idem: string|null, hash: string): Promise<ReconfigurationResult|null> {
    if (!idem) return null;
    const operation = await manager.getRepository(ProxyOperation).findOneBy({actorId,endpointScope,idempotencyKey:idem});
    if (!operation) return null;
    if (operation.payloadHash !== hash) throw conflict('PROXY_IDEMPOTENCY_CONFLICT');
    const jobs = await manager.getRepository(ProxyReconfigurationJob).findBy({operationId:operation.id});
    return {response:ProxyOperationResponseDto.fromEntity(operation,jobs),replayed:true};
  }
  private async assertNoOutstanding(manager: EntityManager,row: Session): Promise<void> {
    if (isDeletionReservation(row.nodeId)) throw conflict('SESSION_DELETION_FENCED');
    const outstanding = await manager.getRepository(ProxyReconfigurationJob).countBy([
      {sessionId:row.id,status:In(['PENDING','RUNNING'])},
      {sessionId:row.id,retirementRequired:true,retirementVerifiedAt:IsNull()},
      {sessionId:row.id,action:'STOP_ONLY',retirementVerifiedAt:IsNull()},
    ]);
    if (outstanding || await hasUnfinishedProxyDeletion(manager,row.id)) throw conflict('LIFECYCLE_BUSY');
  }
  private async persist(manager: EntityManager, rows: Session[], target: string|null, start: ProxyStartPolicy,
    type: ProxyOperationType, actorId: string, endpointScope: string, idem: string|null, hash: string|null, forceRouteChange: boolean, offline = false): Promise<ReconfigurationResult> {
    assertProxyMutationTransaction(manager);
    const deleting = type === 'PROXY_DELETE';
    const completed = offline || (!rows.length && !deleting);
    // Do not supersede or transfer unknown runtime identities in this phase. Reject until proof/worker exists.
    for (const row of rows) {
      await this.assertNoOutstanding(manager,row);
      if (!['RUN','STOP','UNSPECIFIED'].includes(row.lifecycleIntent)) throw conflict('PROXY_ROUTE_STATE_INVALID');
    }
    const operation = manager.create(ProxyOperation,{id:randomUUID(),type,proxyId:target,actorId,endpointScope,
      idempotencyKey:idem,payloadHash:idem?hash:null,status:completed?'COMPLETED':'ACCEPTED',affectedCount:rows.length,
      completedAt:completed?new Date():null,lastErrorCode:null});
    await manager.insert(ProxyOperation,operation);
    const jobs: ProxyReconfigurationJob[] = [];
    for (const row of rows) {
      const deletion = deleting ? planProxyDeletionForSession(target ?? '',row) : null;
      if (deleting && !deletion) throw conflict('LIFECYCLE_BUSY');
      const routeChanged = forceRouteChange || row.assignedProxyId !== target || legacy(row);
      const action = deletion?.action ?? actionFor(row,start);
      const patch = deletion?.patch ?? {assignedProxyId:target,proxyUrl:null,proxyType:null,legacyProxySecretRequired:false,
        proxyConfigVersion:routeChanged?next(row.proxyConfigVersion):row.proxyConfigVersion,
        lifecycleGeneration:next(row.lifecycleGeneration),
        lifecycleIntent:!offline && action==='KEEP_STOPPED'?'STOP' as const:row.lifecycleIntent};
      // Preserve STOP for authorized start until Phase 9 proves retirement. No status/identity/auth writes.
      const result = await manager.update(Session,{id:row.id,assignedProxyId:row.assignedProxyId ?? IsNull(),
        ...(offline ? {nodeId:IsNull(),claimedAt:IsNull(),leaseExpiresAt:IsNull(),nodeUrl:IsNull(),
          everStarted:row.everStarted ?? IsNull(),status:row.status,lifecycleIntent:row.lifecycleIntent} : {}),
        ...(deleting ? {nodeId:row.nodeId ?? IsNull(),claimedAt:row.claimedAt ?? IsNull()} : {}),
        proxyConfigVersion:row.proxyConfigVersion,lifecycleGeneration:row.lifecycleGeneration},patch);
      if (result.affected !== 1) throw conflict('LIFECYCLE_BUSY');
      const job = manager.create(ProxyReconfigurationJob,{id:randomUUID(),operationId:operation.id,sessionId:row.id,
        desiredProxyConfigVersion:patch.proxyConfigVersion!,desiredLifecycleGeneration:patch.lifecycleGeneration!,
        reason:type,action,status:offline?'SUCCEEDED':'PENDING',attempts:0,lastErrorCode:null,leaseOwner:null,leaseToken:null,leaseUntil:null,nextAttemptAt:null,
        // The owner binds the exact recoverable local attempt before any runtime teardown.
        retirementRequired:!offline,retirementAttemptId:null,retirementOwnerId:row.nodeId??null,retirementVerifiedAt:null,completedAt:offline?new Date():null});
      await manager.insert(ProxyReconfigurationJob,job); jobs.push(job);
    }
    return {response:ProxyOperationResponseDto.fromEntity(operation,jobs),replayed:false};
  }
}
