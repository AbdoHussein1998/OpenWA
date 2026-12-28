import { RuntimeBinding } from './entities/runtime-binding.entity';
import { writeFile } from 'node:fs/promises';
import { ConflictException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash, randomUUID } from 'node:crypto';
import { DataSource, EntityManager, IsNull, MoreThan } from 'typeorm';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { hasSafeCrashLineage } from '../session/session-crash-recovery';
import { ProxyReconfigurationJob } from './entities/proxy-reconfiguration-job.entity';
import { SessionRuntimeAttempt, type TrackedRuntimeKind } from './entities/session-runtime-attempt.entity';
import { assertProxyMutationTransaction, withProxyMutationTransaction } from './proxy-allocation-lock';
import type { AllocationRuntimeSnapshot } from './proxy-allocation-context.service';

const isSupportedBrowserId=(s:string)=>/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(s);
const blocked = () => new ConflictException({ code: 'RUNTIME_ATTEMPT_UNVERIFIED', message: 'Runtime attempt requires verified retirement' });
export const noOpenRuntimeAttempt = `NOT EXISTS (SELECT 1 FROM "session_runtime_attempts" a WHERE a."sessionId" = "sessions"."id" AND a."retiredAt" IS NULL)`;
export interface RuntimeReservation { readonly id: string; readonly sessionId: string; readonly ownerId: string; readonly sessionName: string; readonly kind: TrackedRuntimeKind; }

/** Capture launch identity here. Only crash recovery consumes independent exit evidence. */
@Injectable()
export class SessionRuntimeAttemptService {
  readonly incarnation = randomUUID();
  constructor(@InjectDataSource('data') private readonly source: DataSource) {}
  get enabled(): boolean { return process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED === 'true'; }

  async bindLaunch(attempt: RuntimeReservation,browserId:string) {
    if(attempt.kind!=='chromium-direct'||!['observe','verified'].includes(process.env.SESSION_RECOVERY_MODE??'')) return;
    if(!isSupportedBrowserId(browserId)) throw blocked();
    // Only deployments explicitly configured with the host observer write this marker.
    await writeFile('/tmp/openwa-incarnation-'+this.incarnation,this.incarnation,{flag:'wx',mode:0o600})
      .catch((e:NodeJS.ErrnoException)=>{if(e.code!=='EEXIST') throw e;});
    await withProxyMutationTransaction(this.source,async manager=>{
      await this.requireOwner(manager,attempt);
      const row=await this.repository(manager).findOneBy({...this.criteria(attempt),retiredAt:IsNull()});
      if(!row||!['RESERVED','ACTIVE'].includes(row.state)) throw blocked();
      await manager.insert(RuntimeBinding,{browserId,attemptId:row.id,incarnation:row.incarnation,
        sessionId:row.sessionId,fingerprint:row.providerFingerprint,boundAt:String(Date.now())});
    });
  }

  private repository(manager: EntityManager) { return manager.getRepository(SessionRuntimeAttempt); }
  async hasHistory(manager: EntityManager, sessionId: string): Promise<boolean> {
    return this.repository(manager).existsBy({ sessionId });
  }
  async hasOpen(manager: EntityManager, sessionId: string): Promise<boolean> {
    return this.repository(manager).existsBy({ sessionId, retiredAt: IsNull() });
  }
  async hasRetiredLineage(manager: EntityManager, sessionId: string): Promise<boolean> {
    return await this.hasHistory(manager, sessionId) && !await this.hasOpen(manager, sessionId);
  }
  async hasVerifiedReference(manager: EntityManager, sessionId: string, ownerId: string, reference: string): Promise<boolean> {
    return await this.hasRetiredLineage(manager,sessionId) && this.repository(manager).existsBy({
      sessionId,ownerId,incarnation:this.incarnation,retirementReference:reference,state:'RETIRED',
    });
  }
  /** Durable proof survives process loss; only previously committed adapter proof is consumed.
   * Never converts an open attempt or lease expiration into retirement evidence. */
  async hasDurableStopProof(manager: EntityManager, session: Session, job: ProxyReconfigurationJob): Promise<boolean> {
    assertProxyMutationTransaction(manager);
    if (session.everStarted !== true || session.id !== job.sessionId ||
        session.lifecycleIntent !== 'STOP' || session.lifecycleGeneration !== job.desiredLifecycleGeneration ||
        session.proxyConfigVersion !== job.desiredProxyConfigVersion) return false;
    const history = await this.repository(manager).findBy({sessionId:session.id});
    if (!hasSafeCrashLineage(session, history)) return false;
    if (job.retirementAttemptId && !job.retirementOwnerId) return false;
    const owner = job.retirementOwnerId ?? session.nodeId;
    if (session.nodeId && owner !== session.nodeId) return false;
    return history.some(a => (!owner || a.ownerId === owner) &&
      (!job.retirementAttemptId || a.retirementReference === job.retirementAttemptId));
  }

  async belongsToCurrentIncarnation(manager: EntityManager, sessionId: string, ownerId: string): Promise<boolean> {
    const open = await this.repository(manager).findOneBy({sessionId, retiredAt:IsNull()});
    return !open || (open.ownerId === ownerId && open.incarnation === this.incarnation);
  }

  /** Proof for dropping an already closed *local* retained handle after job commit failed. */
  async isVerifiedRetired(attempt: RuntimeReservation): Promise<boolean> {
    const row = await this.repository(this.source.manager).findOneBy(this.criteria(attempt));
    return !!row && row.state === 'RETIRED' && !!row.retiredAt && !!row.retirementReference;
  }

  async assertNoOpen(sessionId: string): Promise<void> {
    if (await this.hasOpen(this.source.manager, sessionId)) throw blocked();
  }
  async participates(manager: EntityManager, row: Session, allowLegacyEnrollment = false): Promise<boolean> {
    // Existing ledger records remain enforced even when enrollment is disabled. Legacy history
    // cannot be retroactively declared clean unless explicit single-node local mode opts in.
    return await this.hasHistory(manager, row.id) || (this.enabled && (row.everStarted === false || allowLegacyEnrollment));
  }
  async reserve(manager: EntityManager, row: Session, ownerId: string, id: string,
    snapshot: AllocationRuntimeSnapshot, allowLegacyEnrollment = false): Promise<RuntimeReservation> {
    assertProxyMutationTransaction(manager);
    if (!await this.participates(manager, row, allowLegacyEnrollment) || await this.hasOpen(manager, row.id)) throw blocked();
    const kind = snapshot.retirementKind;
    if (kind !== 'baileys' && kind !== 'chromium-direct' && kind !== 'managed-cdp') throw blocked();
    // Fingerprint identifies the captured selection only; it is NOT network or host evidence.
    await manager.insert(SessionRuntimeAttempt, { id, sessionId: row.id, ownerId, incarnation: this.incarnation,
      proxyConfigVersion: row.proxyConfigVersion, lifecycleGeneration: row.lifecycleGeneration,
      runtimeKind: kind, providerFingerprint: createHash('sha256').update(snapshot.key).digest('hex'),
      state: 'RESERVED', retirementReference: null, reservedAt: new Date(), retiredAt: null });
    return Object.freeze({ id, sessionId: row.id, ownerId, sessionName:row.name, kind });
  }
  private criteria(attempt: RuntimeReservation) {
    return { id: attempt.id, sessionId: attempt.sessionId, ownerId: attempt.ownerId, incarnation: this.incarnation, runtimeKind: attempt.kind };
  }
  private async requireOwner(manager: EntityManager, attempt: RuntimeReservation): Promise<Session> {
    const row = await manager.getRepository(Session).findOneBy({ id: attempt.sessionId, nodeId: attempt.ownerId, leaseExpiresAt: MoreThan(new Date()) });
    if (!row) throw blocked();
    return row;
  }
  async assertAdmitted(attempt: RuntimeReservation): Promise<void> {
    const row = await this.repository(this.source.manager).findOneBy(this.criteria(attempt));
    if (!row || row.retiredAt || !['RESERVED','ACTIVE'].includes(row.state)) throw blocked();
    const session = await this.requireOwner(this.source.manager, attempt);
    if (session.lifecycleIntent !== 'RUN' || session.lifecycleGeneration !== row.lifecycleGeneration ||
        session.proxyConfigVersion !== row.proxyConfigVersion) throw blocked();
  }
  async activate(attempt: RuntimeReservation): Promise<void> {
    await withProxyMutationTransaction(this.source, async manager => {
      const session = await this.requireOwner(manager, attempt);
      const row = await this.repository(manager).findOneBy(this.criteria(attempt));
      if (!row || row.state !== 'RESERVED' || session.lifecycleIntent !== 'RUN' ||
          session.lifecycleGeneration !== row.lifecycleGeneration || session.proxyConfigVersion !== row.proxyConfigVersion) throw blocked();
      if ((await manager.update(SessionRuntimeAttempt, { ...this.criteria(attempt), state:'RESERVED', retiredAt:IsNull() }, { state:'ACTIVE' })).affected !== 1) throw blocked();
    });
  }
  /** Durable ordinary STOP. Drain/shutdown callers do not change desired intent. */
  async requestStop(sessionId: string, ownerId: string, explicit: boolean, requireIdle = false): Promise<boolean> {
    return withProxyMutationTransaction(this.source, async manager => {
      const row = await manager.getRepository(Session).findOneBy({ id: sessionId });
      if (!row || !await this.participates(manager, row)) return false;
      if (row.nodeId !== null && row.nodeId !== ownerId) throw blocked();
      if (this.enabled && ownerId.startsWith('runtime:') &&
          (row.nodeId !== ownerId || !row.claimedAt || !row.leaseExpiresAt || row.leaseExpiresAt <= new Date())) throw blocked();
      const open = await this.repository(manager).findOneBy({ sessionId, retiredAt:IsNull() });
      if (open && (requireIdle || open.ownerId !== ownerId || open.incarnation !== this.incarnation || !row.leaseExpiresAt || row.leaseExpiresAt <= new Date())) throw blocked();
      if (await manager.getRepository(ProxyReconfigurationJob).existsBy([
        {sessionId,retirementRequired:true,retirementVerifiedAt:IsNull()}, {sessionId,action:'STOP_ONLY',retirementVerifiedAt:IsNull()},
      ])) throw blocked();
      if (explicit && row.lifecycleIntent !== 'STOP') {
        if (!Number.isSafeInteger(row.lifecycleGeneration) || row.lifecycleGeneration < 0 || row.lifecycleGeneration >= 2147483647) throw blocked();
        if ((await manager.update(Session, {id:sessionId,nodeId:row.nodeId ?? IsNull(),lifecycleIntent:row.lifecycleIntent,
          lifecycleGeneration:row.lifecycleGeneration,proxyConfigVersion:row.proxyConfigVersion},
        {lifecycleIntent:'STOP',lifecycleGeneration:row.lifecycleGeneration+1})).affected !== 1) throw blocked();
      }
      return true;
    });
  }
  /** Bind exact adapter retirement identity before touching its runtime. */
  async beginRetirement(attempt: RuntimeReservation, reference: string): Promise<void> {
    const unlaunched = attempt.kind === 'chromium-direct' &&
      reference === 'chromium-direct-unlaunched:' + attempt.id && isSupportedBrowserId(attempt.id);
    if (!unlaunched && !new RegExp(`^${attempt.kind}:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$`).test(reference)) throw blocked();
    if (attempt.kind === 'baileys' && reference !== `baileys:${attempt.id}`) throw blocked();
    await withProxyMutationTransaction(this.source, async manager => {
      await this.requireOwner(manager, attempt);
      const row = await this.repository(manager).findOneBy(this.criteria(attempt));
      if (row?.state === 'RETIRED' && row.retiredAt && row.retirementReference === reference) return;
      if (unlaunched && row?.state !== 'RESERVED' &&
          !(row?.state === 'RETIRING' && row.retirementReference === reference)) throw blocked();
      if (!row || row.retiredAt || (row.retirementReference !== null && row.retirementReference !== reference)) throw blocked();
      if ((await manager.update(SessionRuntimeAttempt, {...this.criteria(attempt), state:row.state, retiredAt:IsNull()},
        {state:'RETIRING',retirementReference:reference})).affected !== 1) throw blocked();
    });
  }
  /** Called only after adapter-specific verified close and local callback drain. */
  async finishRetirement(attempt: RuntimeReservation, reference: string): Promise<void> {
    await withProxyMutationTransaction(this.source, async manager => {
      await this.requireOwner(manager, attempt);
      const row = await this.repository(manager).findOneBy(this.criteria(attempt));
      if (row?.state === 'RETIRED' && row.retiredAt && row.retirementReference === reference) return;
      if ((await manager.update(SessionRuntimeAttempt, {...this.criteria(attempt),state:'RETIRING',retirementReference:reference,retiredAt:IsNull()},
        {state:'RETIRED',retiredAt:new Date()})).affected !== 1) throw blocked();
    });
  }
}
