import { In, IsNull, LessThan, MoreThan, Repository } from 'typeorm';
import { Session, SessionStatus } from './entities/session.entity';
import { SessionRuntimeAttempt } from '../proxy/entities/session-runtime-attempt.entity';
import { ProxyReconfigurationJob } from '../proxy/entities/proxy-reconfiguration-job.entity';
import { withProxyMutationTransaction } from '../proxy/proxy-allocation-lock';
import { isSupportedRetirementAttemptId } from '../proxy/domain/proxy-retirement-policy';

const ACTIVE = [SessionStatus.READY, SessionStatus.INITIALIZING, SessionStatus.QR_READY,
  SessionStatus.AUTHENTICATING, SessionStatus.ACTION_REQUIRED];
const STRICT_OWNER = /^runtime:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const validDate = (value: Date | null): value is Date => value instanceof Date && Number.isFinite(value.getTime());
const version = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 2147483647;
export type CrashRecoveryResult = 'RECOVERED' | 'UNCHANGED' | 'OWNER_FENCED' | 'RUNTIME_UNVERIFIED' | 'JOB_FENCED';

/** Only committed local retirement evidence is consumable after process loss.
 * RESERVED is an obligation too: a crash may have happened after external launch. */
export function hasSafeCrashLineage(row: Session, history: readonly SessionRuntimeAttempt[]): boolean {
  if (!version(row.lifecycleGeneration) || !version(row.proxyConfigVersion)) return false;
  if (row.everStarted === false) return history.length === 0 &&
    [SessionStatus.CREATED, SessionStatus.DISCONNECTED].includes(row.status);
  if (row.everStarted !== true || history.length === 0) return false;
  return history.every(a => a.sessionId === row.id && a.state === 'RETIRED' &&
    validDate(a.reservedAt) && validDate(a.retiredAt) && a.retiredAt >= a.reservedAt &&
    version(a.lifecycleGeneration) && a.lifecycleGeneration <= row.lifecycleGeneration &&
    version(a.proxyConfigVersion) && a.proxyConfigVersion <= row.proxyConfigVersion &&
    ['baileys','chromium-direct','managed-cdp'].includes(a.runtimeKind) &&
    isSupportedRetirementAttemptId(a.retirementReference) &&
    a.retirementReference!.startsWith(`${a.runtimeKind}:`) &&
    (a.runtimeKind !== 'baileys' || a.retirementReference === `baileys:${a.id}`) &&
    !!a.ownerId && !!a.incarnation && (!a.ownerId.startsWith('runtime:') || a.ownerId === `runtime:${a.incarnation}`));
}

/** DB-only recovery. Does not terminate processes, create retirement proof, replay jobs,
 * touch auth data, change desired intent or start engines. All participating writers
 * use the same allocation transaction. Legacy/mixed-version writers are unsupported. */
export class SessionCrashRecovery {
  private cursor: string | undefined;
  private scanning = false;
  constructor(private readonly sessions: Repository<Session>, private readonly ownerId: string) {}

  async recover(id: string): Promise<CrashRecoveryResult> {
    return withProxyMutationTransaction(this.sessions.manager.connection, async manager => {
      const row = await manager.getRepository(Session).findOneBy({id});
      if (!row) return 'UNCHANGED';
      const now = new Date();
      const ownerless = row.nodeId === null && row.claimedAt === null && row.leaseExpiresAt === null;
      if (ownerless) {
        if (row.nodeUrl !== null) return 'OWNER_FENCED';
        if (!ACTIVE.includes(row.status)) return 'UNCHANGED';
      } else if (!row.nodeId || !STRICT_OWNER.test(row.nodeId) || row.nodeId === this.ownerId ||
          !validDate(row.claimedAt) || !validDate(row.leaseExpiresAt) || row.claimedAt >= row.leaseExpiresAt ||
          row.leaseExpiresAt > now) return 'OWNER_FENCED';
      if (!['RUN','STOP','UNSPECIFIED'].includes(row.lifecycleIntent)) return 'RUNTIME_UNVERIFIED';
      const jobs = await manager.getRepository(ProxyReconfigurationJob).findBy({sessionId:id});
      // The job store owns any pinned retirement identity and operation finalization.
      // Do not erase its predecessor owner or replay a replacement after a crash.
      if (jobs.some(j => !['SUCCEEDED','SUPERSEDED'].includes(j.status) || (!j.retirementVerifiedAt &&
          (j.retirementRequired || j.action === 'STOP_ONLY')))) return 'JOB_FENCED';
      const history = await manager.getRepository(SessionRuntimeAttempt).findBy({sessionId:id});
      if (!hasSafeCrashLineage(row, history)) return 'RUNTIME_UNVERIFIED';
      const result = await manager.update(Session, {id, nodeId:row.nodeId ?? IsNull(),
        claimedAt:row.claimedAt ?? IsNull(), leaseExpiresAt:row.leaseExpiresAt ?? IsNull(), nodeUrl:row.nodeUrl ?? IsNull(),
        status:row.status, everStarted:row.everStarted!, lifecycleIntent:row.lifecycleIntent,
        lifecycleGeneration:row.lifecycleGeneration, proxyConfigVersion:row.proxyConfigVersion},
        {nodeId:null,claimedAt:null,leaseExpiresAt:null,nodeUrl:null,
          status:row.everStarted === false && row.status === SessionStatus.CREATED ? SessionStatus.CREATED : SessionStatus.DISCONNECTED});
      return result.affected === 1 ? 'RECOVERED' : 'UNCHANGED';
    });
  }

  /** One bounded keyset page per tick; permanently fenced rows cannot starve later IDs.
   * Candidate reads are advisory only; each row is revalidated under the write lock. */
  async scanPage(): Promise<Partial<Record<CrashRecoveryResult, number>>> {
    if (this.scanning) return {};
    this.scanning = true;
    try {
      const after = this.cursor ? {id:MoreThan(this.cursor)} : {};
      const rows = await this.sessions.find({where:[
        {...after,leaseExpiresAt:LessThan(new Date())},
        {...after,nodeId:IsNull(),claimedAt:IsNull(),leaseExpiresAt:IsNull(),status:In(ACTIVE)},
      ],select:{id:true},order:{id:'ASC'},take:64});
      const counts: Partial<Record<CrashRecoveryResult, number>> = {};
      for (const row of rows) {
        const result = await this.recover(row.id);
        counts[result] = (counts[result] ?? 0) + 1;
        this.cursor = row.id;
      }
      if (rows.length < 64) this.cursor = undefined;
      return counts;
    } finally { this.scanning = false; }
  }
}
