import { recordProxyMetric } from '../../common/metrics/proxy-metrics';
import { requireRestartClaim, requireRestartLineage, type ProxyRestartAdmission } from './proxy-restart-admission';
import { SessionRuntimeAttemptService, type RuntimeReservation } from './session-runtime-attempt.service';
import { ConflictException, HttpException, Injectable, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, IsNull, MoreThan, Not } from 'typeorm';
import { assertProxyMutationTransaction, withProxyMutationTransaction } from './proxy-allocation-lock';
import { normalizeLegacyNetwork, type EffectiveNetworkConfig, type ProxyNetworkConfig } from '../../engine/network/effective-network-config';
import { Session, SessionStatus } from '../session/entities/session.entity';
import type { Proxy } from './entities/proxy.entity';
import { ProxyReconfigurationJob } from './entities/proxy-reconfiguration-job.entity';
import { ProxyRegistryService } from './proxy-registry.service';
import { ProxyAllocationContextService, type ProxyAllocationContext } from './proxy-allocation-context.service';
import { isSupportedRetirementAttemptId } from './domain/proxy-retirement-policy';
import { hasUnfinishedProxyDeletion } from './proxy-operation.service';
import { allowUnverifiedLocalProxy } from './proxy-configuration.policy';
import { recentProxyConnection } from './proxy-test-policy';

/** Transient secret-bearing route; never persist or log it. */
export interface ResolvedSessionRoute {
  readonly sessionId: string;
  readonly sessionName: string;
  readonly network: EffectiveNetworkConfig;
  readonly source: 'managed' | 'legacy' | 'direct';
  readonly proxyId: string | null;
  readonly proxyConfigVersion: number;
  readonly lifecycleGeneration: number;
  readonly lifecycleIntent: Session['lifecycleIntent'];
  readonly configRevision: number | null;
  readonly context?: ProxyAllocationContext;
  readonly restart?: ProxyRestartAdmission;
}

const routeErrors: Record<string, string> = {
  PROXY_RUNTIME_UNSUPPORTED: 'The selected engine does not support this proxy configuration.',
  PROXY_RUNTIME_EVIDENCE_REQUIRED: 'Proxy assigned. Engine routing is unverified and this session is not enabled for a proxy trial.',
  PROXY_TEST_REQUIRED: 'Test the assigned proxy again. A trial requires a TCP connection within the last 24 hours.',
  PROXY_REFERENCE_UNAVAILABLE: 'The assigned proxy is missing or no longer deployed.',
};
const unavailable = (code: string) => new ServiceUnavailableException({
  code, message: routeErrors[code] ?? 'Session route cannot be safely resolved',
});
export class RouteAttemptRetiredError extends ConflictException {
  constructor() { super({ code: 'PROXY_ROUTE_ATTEMPT_RETIRED', message: 'PROXY_ROUTE_ATTEMPT_RETIRED' }); }
}

function equalNetwork(a: EffectiveNetworkConfig, b: EffectiveNetworkConfig): boolean {
  if (a.mode === 'direct' || b.mode === 'direct') return a.mode === b.mode;
  return a.protocol === b.protocol && a.host === b.host && a.port === b.port &&
    a.authentication?.username === b.authentication?.username && a.authentication?.password === b.authentication?.password;
}

@Injectable()
export class ProxyResolverService {
  constructor(@InjectDataSource('data') private readonly source: DataSource,
    private readonly registry: ProxyRegistryService, private readonly contexts: ProxyAllocationContextService,
    @Optional() private readonly attempts?: SessionRuntimeAttemptService) {}

  /** Read persisted desired state every time. Never allocate, mutate or probe the network. */
  async resolve(id: string, restart?: ProxyRestartAdmission): Promise<ResolvedSessionRoute> {
    try {
      const row = await this.source.getRepository(Session).findOneBy({ id });
      if (!row) throw new NotFoundException({ code: 'SESSION_NOT_FOUND' });
      if (row.lifecycleIntent === 'STOP') throw new ConflictException({ code: 'PROXY_STOP_INTENT' });
      if (!['UNSPECIFIED', 'RUN'].includes(row.lifecycleIntent) ||
          !Number.isSafeInteger(row.proxyConfigVersion) || row.proxyConfigVersion < 0 ||
          !Number.isSafeInteger(row.lifecycleGeneration) || row.lifecycleGeneration < 0) throw unavailable('PROXY_ROUTE_STATE_INVALID');
      const outstanding = await this.source.getRepository(ProxyReconfigurationJob).countBy([
        { sessionId: id, retirementRequired: true, retirementVerifiedAt: IsNull() },
        { sessionId: id, action: 'STOP_ONLY', retirementVerifiedAt: IsNull() },
      ]);
      if (restart) {
        if (!this.attempts?.enabled || row.lifecycleIntent !== 'RUN') throw new RouteAttemptRetiredError();
        const job = await requireRestartClaim(this.source.manager,row,restart.lease,this.attempts.incarnation);
        await requireRestartLineage(this.source.manager,row,job,restart.replacementId,false,this.attempts.incarnation);
      } else if (outstanding > 0) throw new ConflictException({ code: 'PROXY_RETIREMENT_PENDING' });
      const route = await this.resolveNetwork(this.source.manager, row);
      return restart ? Object.freeze({...route,restart}) : route;
    } catch (error) {
      recordProxyMetric('route_rejected');
      // Do not propagate SQL parameters, malformed URL strings or decrypted config.
      if (error instanceof HttpException) throw error;
      throw unavailable('PROXY_ROUTE_UNAVAILABLE');
    }
  }

  private async resolveNetwork(manager: EntityManager, row: Session): Promise<ResolvedSessionRoute> {
    const common = { sessionId: row.id, sessionName: row.name, proxyConfigVersion: row.proxyConfigVersion,
      lifecycleGeneration: row.lifecycleGeneration, lifecycleIntent: row.lifecycleIntent };
    if (row.legacyProxySecretRequired) throw unavailable('PROXY_LEGACY_SECRET_REQUIRED');
    if (row.assignedProxyId != null) {
      if (row.proxyUrl != null || row.proxyType != null || row.proxyConfigVersion < 1) {
        throw unavailable('PROXY_ROUTE_STATE_INVALID');
      }
      let proxy: Proxy;
      try { proxy = await this.registry.load(manager, row.assignedProxyId, true); }
      catch { throw unavailable('PROXY_REFERENCE_UNAVAILABLE'); }
      if (proxy.status !== 'DEPLOYED' || !Number.isSafeInteger(proxy.configRevision) || proxy.configRevision < 0) {
        throw unavailable('PROXY_REFERENCE_UNAVAILABLE');
      }
      let network: ProxyNetworkConfig;
      try { network = this.registry.network(proxy); } catch { throw unavailable('PROXY_SECRET_OR_CONFIGURATION_UNAVAILABLE'); }
      const context = this.contexts.capture();
      const support = context.support(network);
      const supportedLocalEngine =
        context.runtime?.retirementKind === 'chromium-direct' ||
        context.runtime?.retirementKind === 'baileys';
      // Explicit single-node local override: bypass trial UUID and exit probe freshness,
      // while keeping hard-unsupported runtimes/protocols rejected above.
      const unverifiedLocal = support === 'unknown' && this.attempts?.enabled &&
        allowUnverifiedLocalProxy() && supportedLocalEngine;
      // A local trial does not change eligibility or permit a direct fallback.
      const trial = support === 'unknown' && this.attempts?.enabled &&
        process.env.PROXY_TRIAL_SESSION_ID === row.id &&
        context.runtime.runtimeKind === 'chromium-direct' &&
        !process.env.NODE_URL && process.env.BROWSER_PACKAGE_CLUSTER_MODE !== 'true';
      if (unverifiedLocal) {
        // Admitted under explicit local unverified mode.
      } else if (trial) {
        if (!recentProxyConnection(proxy)) throw unavailable('PROXY_TEST_REQUIRED');
      } else if (support !== 'verified') {
        if (support === 'unknown') recordProxyMetric('evidence_unavailable');
        throw unavailable(support === 'unsupported' ? 'PROXY_RUNTIME_UNSUPPORTED' : 'PROXY_RUNTIME_EVIDENCE_REQUIRED');
      }
      return Object.freeze({ ...common, network, source: 'managed', proxyId: proxy.id, configRevision: proxy.configRevision, context });
    }
    const network = normalizeLegacyNetwork(row);
    return Object.freeze({ ...common, network, source: network.mode === 'proxy' ? 'legacy' : 'direct', proxyId: null, configRevision: null });
  }

  /** Under the job transaction, validate the current desired route before RUN or success.
   * Includes selection even for direct routes so the replacement fingerprint can be checked. */
  async validateRestartNetwork(manager: EntityManager, row: Session): Promise<ProxyAllocationContext> {
    assertProxyMutationTransaction(manager);
    const route = await this.resolveNetwork(manager,row);
    const context = route.context ?? this.contexts.capture();
    this.contexts.assertCurrent(context);
    return context;
  }

  /** Called only for an explicit user Start once the local owner has excluded active engines. */
  async prepareUserStart(id: string, owner: string): Promise<void> {
    try { await withProxyMutationTransaction(this.source, async manager => {
      const row = await manager.getRepository(Session).findOneBy({id});
      if (!row || row.lifecycleIntent !== 'STOP') return;
      const unverifiedLocal = allowUnverifiedLocalProxy() && !!this.attempts?.enabled;
      if ((!unverifiedLocal && row.everStarted === null) || row.nodeId !== owner || !row.leaseExpiresAt || row.leaseExpiresAt <= new Date() ||
        !(unverifiedLocal
          ? [SessionStatus.CREATED, SessionStatus.DISCONNECTED, SessionStatus.FAILED]
          : [SessionStatus.CREATED, SessionStatus.DISCONNECTED]).includes(row.status) ||
        !Number.isSafeInteger(row.proxyConfigVersion) || row.proxyConfigVersion < 0 ||
        !Number.isSafeInteger(row.lifecycleGeneration) || row.lifecycleGeneration < 0 || row.lifecycleGeneration >= 2147483647) {
        throw new RouteAttemptRetiredError();
      }
      const jobs = manager.getRepository(ProxyReconfigurationJob);
      const count = await jobs.countBy([
        {sessionId:id,status:In(['PENDING', 'RUNNING'])},
        {sessionId:id,retirementRequired:true,retirementVerifiedAt:IsNull()},
        {sessionId:id,action:'STOP_ONLY',retirementVerifiedAt:IsNull()},
      ]);
      if (count || await hasUnfinishedProxyDeletion(manager,id)) throw new RouteAttemptRetiredError();
      if (this.attempts && await this.attempts.hasOpen(manager,id)) throw new RouteAttemptRetiredError();
      if (!unverifiedLocal && row.everStarted && !await this.attempts?.hasRetiredLineage(manager,id)) {
        const proof = await jobs.findOneBy({sessionId:id, action:In(['KEEP_STOPPED', 'STOP_ONLY']), status:'SUCCEEDED',
          retirementRequired:true, retirementVerifiedAt:Not(IsNull()), desiredLifecycleGeneration:row.lifecycleGeneration,
          desiredProxyConfigVersion:row.proxyConfigVersion});
        if (row.status !== SessionStatus.DISCONNECTED || !proof?.retirementOwnerId ||
          !isSupportedRetirementAttemptId(proof.retirementAttemptId)) throw new RouteAttemptRetiredError();
      }
      // Positive never-admitted lineage (including fresh-target restore) must not
      // be converted into an untracked launch when runtime enrollment is disabled.
      if (row.everStarted === false && this.attempts && !this.attempts.enabled) throw new RouteAttemptRetiredError();
      // Validate the desired network inside the transaction. Unsupported or unavailable
      // managed routing leaves the STOP generation intact.
      const route = await this.resolveNetwork(manager, row);
      if (route.context) this.contexts.assertCurrent(route.context);
      const result = await manager.update(Session, {id, nodeId:owner, claimedAt:row.claimedAt ?? IsNull(),
        leaseExpiresAt:MoreThan(new Date()), status:row.status, everStarted:row.everStarted ?? IsNull(), lifecycleIntent:'STOP',
        lifecycleGeneration:row.lifecycleGeneration, proxyConfigVersion:row.proxyConfigVersion},
      {lifecycleIntent:'RUN', lifecycleGeneration:row.lifecycleGeneration+1});
      if (result.affected !== 1) throw new RouteAttemptRetiredError();
    }); } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new RouteAttemptRetiredError();
    }
  }

  /** Persist a conservative launch-attempt marker BEFORE factory creation. A failed launch still
   * counts: false must mean no launch was ever admitted, not just no successful READY event.
   * Serialize against desired-state jobs; revalidate the route again outside the transaction.
   */
  async recordLaunchAdmission(expected: ResolvedSessionRoute, owner: string): Promise<boolean> {
    return (await this.admitRuntime(expected, owner)).firstAdmission;
  }

  async admitRuntime(expected: ResolvedSessionRoute, owner: string, attemptId?: string, savedReconnect = false): Promise<{
    firstAdmission: boolean; reservation?: RuntimeReservation; route: ResolvedSessionRoute; context?: ProxyAllocationContext;
  }> {
    try { return await withProxyMutationTransaction(this.source, async manager => {
      const row=await manager.getRepository(Session).findOneBy({id:expected.sessionId});
      if(!row || row.name!==expected.sessionName || row.nodeId!==owner || !row.leaseExpiresAt || row.leaseExpiresAt<=new Date() ||
        row.lifecycleIntent!==expected.lifecycleIntent || row.lifecycleIntent==='STOP' || row.assignedProxyId!==expected.proxyId ||
        row.lifecycleGeneration!==expected.lifecycleGeneration || row.proxyConfigVersion!==expected.proxyConfigVersion)
        throw new RouteAttemptRetiredError();
      const count=await manager.getRepository(ProxyReconfigurationJob).countBy([
        {sessionId:row.id,retirementRequired:true,retirementVerifiedAt:IsNull()},
        {sessionId:row.id,action:'STOP_ONLY',retirementVerifiedAt:IsNull()},
      ]);
      if (expected.restart) {
        if (!this.attempts?.enabled || expected.restart.replacementId !== attemptId || expected.restart.lease.owner !== owner || row.lifecycleIntent !== 'RUN') throw new RouteAttemptRetiredError();
        const job = await requireRestartClaim(manager,row,expected.restart.lease,this.attempts.incarnation);
        await requireRestartLineage(manager,row,job); // exactly one reservation per job generation
      } else if(count) throw new RouteAttemptRetiredError();
      if (this.attempts && await this.attempts.hasOpen(manager,row.id)) throw new RouteAttemptRetiredError();
      // Legacy route edits can change the endpoint without advancing the managed
      // generation. Re-resolve all routes before marking a launch as admitted.
      const fresh = await this.resolveNetwork(manager,row);
      if (fresh.source !== expected.source || fresh.proxyId !== expected.proxyId ||
          fresh.configRevision !== expected.configRevision || !equalNetwork(fresh.network,expected.network)) throw new RouteAttemptRetiredError();
      if (expected.context) this.contexts.assertCurrent(expected.context);
      if (fresh.context) this.contexts.assertCurrent(fresh.context);
      if (row.everStarted === false && row.lifecycleIntent === 'RUN' && this.attempts && !this.attempts.enabled) throw new RouteAttemptRetiredError();
      const allowLegacyEnrollment = allowUnverifiedLocalProxy() && !!this.attempts?.enabled &&
        expected.source === 'managed' && !expected.restart &&
        (expected.context?.runtime?.retirementKind === 'chromium-direct' || expected.context?.runtime?.retirementKind === 'baileys');
      const tracked = !!this.attempts && await this.attempts.participates(manager,row,allowLegacyEnrollment);
      if (expected.restart && !tracked) throw new RouteAttemptRetiredError();
      if (expected.source === 'managed' && (!tracked || !expected.context)) throw new RouteAttemptRetiredError();
      if (tracked && !attemptId) throw new RouteAttemptRetiredError();
      const context = tracked ? this.contexts.capture() : undefined;
      if (savedReconnect && (context?.runtime.retirementKind !== 'chromium-direct' ||
          row.status !== SessionStatus.DISCONNECTED || row.lifecycleIntent !== 'RUN'))
        throw new RouteAttemptRetiredError();
      if (context && expected.context) this.contexts.assertCurrent(expected.context);
      const result=await manager.update(Session,{id:row.id,nodeId:owner,claimedAt:row.claimedAt ?? IsNull(),
        leaseExpiresAt:MoreThan(new Date()),lifecycleIntent:row.lifecycleIntent,everStarted:row.everStarted ?? IsNull(),
        lifecycleGeneration:row.lifecycleGeneration,proxyConfigVersion:row.proxyConfigVersion},
        tracked ? {everStarted:true,lifecycleIntent:'RUN'} : {everStarted:true});
      if(result.affected!==1) throw new RouteAttemptRetiredError();
      const reservation = tracked && context && attemptId ? await this.attempts!.reserve(manager,row,owner,attemptId,context.runtime,allowLegacyEnrollment) : undefined;
      if (expected.context) this.contexts.assertCurrent(expected.context);
      return {firstAdmission:row.everStarted===false, reservation, context,
        route:reservation ? Object.freeze({...expected,lifecycleIntent:'RUN' as const}) : expected};
    }); } catch { throw new RouteAttemptRetiredError(); }
  }

  assertRuntimeSelection(context: ProxyAllocationContext): void { this.contexts.assertCurrent(context); }

  /** Verify the exact attempt's persisted route, versions and provider before opening I/O. */
  async assertCurrent(expected: ResolvedSessionRoute): Promise<void> {
    try {
      // Adapter callbacks retain the internal admission. Once the exact job completes,
      // return to normal route admission; never let a succeeded token admit a new launch.
      let restart = expected.restart;
      if (restart) {
        const job = await this.source.getRepository(ProxyReconfigurationJob).findOneBy({id:restart.lease.jobId});
        if (job?.status === 'SUCCEEDED' && job.retirementVerifiedAt && job.sessionId === expected.sessionId &&
            job.desiredLifecycleGeneration === expected.lifecycleGeneration && job.desiredProxyConfigVersion === expected.proxyConfigVersion) restart = undefined;
      }
      const current = await (restart ? this.resolve(expected.sessionId,restart) : this.resolve(expected.sessionId));
      if (current.sessionName !== expected.sessionName || current.proxyId !== expected.proxyId ||
          current.source !== expected.source || current.proxyConfigVersion !== expected.proxyConfigVersion ||
          current.lifecycleGeneration !== expected.lifecycleGeneration || current.lifecycleIntent !== expected.lifecycleIntent ||
          current.configRevision !== expected.configRevision || !equalNetwork(current.network, expected.network)) throw new RouteAttemptRetiredError();
      if (expected.context) this.contexts.assertCurrent(expected.context);
    } catch { throw new RouteAttemptRetiredError(); }
  }
}
