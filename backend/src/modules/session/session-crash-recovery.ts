import { SessionRestartOperation } from './entities/session-restart-operation.entity';
import { recordRecovery } from '../../common/metrics/session-reconnect-metrics';
import { hasUnfinishedProxyDeletion } from '../proxy/proxy-operation.service';
import { ConflictException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { externalCandidate, readExit, revision } from '../proxy/runtime-evidence';
import { RecoveryOperation } from '../proxy/entities/runtime-binding.entity';
import { In, IsNull, LessThan, MoreThan, Repository } from 'typeorm';
import { Session, SessionStatus } from './entities/session.entity';
import { SessionRuntimeAttempt } from '../proxy/entities/session-runtime-attempt.entity';
import { ProxyReconfigurationJob } from '../proxy/entities/proxy-reconfiguration-job.entity';
import { withProxyMutationTransaction } from '../proxy/proxy-allocation-lock';
import { isSupportedRetirementAttemptId } from '../proxy/domain/proxy-retirement-policy';
import type { SameNodeProfileInspection } from '../../engine/browser/browser-profile.manager';

export interface RecoveryCommand {
  requestId: string;
  revision: string;
  reconnect?: true;
}

const ACTIVE = [
  SessionStatus.READY,
  SessionStatus.INITIALIZING,
  SessionStatus.QR_READY,
  SessionStatus.AUTHENTICATING,
  SessionStatus.ACTION_REQUIRED,
];
const STRICT_OWNER = /^runtime:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const validDate = (value: Date | null): value is Date => value instanceof Date && Number.isFinite(value.getTime());
const version = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 2147483647;
export type CrashRecoveryResult = 'RECOVERED' | 'UNCHANGED' | 'OWNER_FENCED' | 'RUNTIME_UNVERIFIED' | 'JOB_FENCED';

/** Only verified retirement history is consumable after process loss.
 * RESERVED is an obligation too: a crash may have happened after external launch. */
export function hasSafeCrashLineage(row: Session, history: readonly SessionRuntimeAttempt[]): boolean {
  if (!version(row.lifecycleGeneration) || !version(row.proxyConfigVersion)) return false;
  if (row.everStarted === false)
    return history.length === 0 && [SessionStatus.CREATED, SessionStatus.DISCONNECTED].includes(row.status);
  if (row.everStarted !== true || history.length === 0) return false;
  return history.every(
    a =>
      a.sessionId === row.id &&
      a.state === 'RETIRED' &&
      validDate(a.reservedAt) &&
      validDate(a.retiredAt) &&
      a.retiredAt >= a.reservedAt &&
      version(a.lifecycleGeneration) &&
      a.lifecycleGeneration <= row.lifecycleGeneration &&
      version(a.proxyConfigVersion) &&
      a.proxyConfigVersion <= row.proxyConfigVersion &&
      ['baileys', 'chromium-direct', 'managed-cdp'].includes(a.runtimeKind) &&
      isSupportedRetirementAttemptId(a.retirementReference) &&
      (a.retirementReference!.startsWith(`${a.runtimeKind}:`) ||
        (a.runtimeKind === 'chromium-direct' && (a.retirementReference!.startsWith('chromium-direct-local:') ||
          a.retirementReference === 'chromium-direct-unlaunched:' + a.id))) &&
      (a.runtimeKind !== 'baileys' || a.retirementReference === `baileys:${a.id}`) &&
      !!a.ownerId &&
      !!a.incarnation &&
      (!a.ownerId.startsWith('runtime:') || a.ownerId === `runtime:${a.incarnation}`),
  );
}

/** Reads independent exit evidence before the transaction. Never terminates processes, replays jobs,
 * touch auth data, change desired intent or start engines. All participating writers
 * use the same allocation transaction. Legacy/mixed-version writers are unsupported. */
export class SessionCrashRecovery {
  private cursor: string | undefined;
  private scanning = false;
  constructor(
    private readonly sessions: Repository<Session>,
    private readonly ownerId: string,
    private readonly localProbe?: (sessionName: string, dbSessionId: string) => Promise<SameNodeProfileInspection>,
  ) {}

  async recover(id: string): Promise<CrashRecoveryResult> {
    return (await this.evaluate(id, 'auto', undefined, true)).result;
  }

  async review(id: string, actor: string, command?: RecoveryCommand, busy?: () => boolean) {
    return this.evaluate(id, actor, command, false, busy);
  }

  private async evaluate(
    id: string,
    actor: string,
    command?: RecoveryCommand,
    automatic = false,
    busy?: () => boolean,
  ) {
    const mode = process.env.SESSION_RECOVERY_MODE ?? '';
    const enabled = ['verified', 'observe'].includes(mode);
    const localEnabled =
      mode === 'local-single-node' &&
      !automatic &&
      !process.env.NODE_URL &&
      process.env.BROWSER_PACKAGE_CLUSTER_MODE !== 'true' &&
      !!this.localProbe;
    const meta = enabled || localEnabled
      ? await this.sessions.findOne({ where: { id }, select: { nodeId: true, name: true } })
      : null;
    const owner = enabled ? meta?.nodeId ?? null : null;
    const evidence = await readExit(owner);
    const localInspection = localEnabled && meta?.name ? await this.localProbe!(meta.name, id) : undefined;
    const probedName = localEnabled ? meta?.name : undefined;
    const details: {
      leaseExpiresAt?: Date | null;
      connectedAt?: Date | null;
      runtimeKind?: string;
      observedAt?: number;
      localProbe?: SameNodeProfileInspection;
      canReconnect?: boolean;
      stopped?: boolean;
      generation?: number;
      proxyVersion?: number;
    } = {};
    const result = (value: CrashRecoveryResult, eligible = false, token?: string) => ({
      result: value,
      eligible,
      revision: token,
      ...details,
      ...(command && value === 'RECOVERED'
        ? { operationId: command.requestId, status: SessionStatus.DISCONNECTED }
        : {}),
    });
    let external = false;
    const decision = await withProxyMutationTransaction(this.sessions.manager.connection, async manager => {
      const conflict = () =>
        new ConflictException({ code: 'RECOVERY_STATE_CHANGED', message: 'Refresh recovery status.' });
      if (command) {
        const prior = await manager.findOneBy(RecoveryOperation, { requestId: command.requestId });
        if (prior) {
          if (prior.actor !== actor || prior.sessionId !== id || prior.revision !== command.revision ||
              !!JSON.parse(prior.evidence).reconnect !== !!command.reconnect) throw conflict();
          return { ...result('RECOVERED'), replayed: true };
        }
      }
      if (busy?.()) throw new ConflictException({ code: 'LIFECYCLE_BUSY', message: 'Session is busy.' });
      const row = await manager.getRepository(Session).findOneBy({ id });
      if (!row) return result('UNCHANGED');
      if (!automatic && !command) {
        details.leaseExpiresAt = row.leaseExpiresAt;
        details.connectedAt = row.connectedAt;
        details.observedAt = evidence?.observed;
        if (localInspection) details.localProbe = localInspection;
      }
      const now = new Date();
      const ownerless = row.nodeId === null && row.claimedAt === null && row.leaseExpiresAt === null;
      const idle = ownerless && localEnabled && row.everStarted && row.phone &&
        [SessionStatus.DISCONNECTED, SessionStatus.FAILED].includes(row.status);
      if (ownerless) {
        if (row.nodeUrl !== null) return result('OWNER_FENCED');
        if (!idle && !ACTIVE.includes(row.status)) return result('UNCHANGED');
      } else if (
        !row.nodeId ||
        !STRICT_OWNER.test(row.nodeId) ||
        row.nodeId === this.ownerId ||
        !validDate(row.claimedAt) ||
        !validDate(row.leaseExpiresAt) ||
        row.claimedAt >= row.leaseExpiresAt ||
        (row.leaseExpiresAt > now && !localEnabled)
      )
        return result('OWNER_FENCED');
      if (!['RUN', 'STOP', 'UNSPECIFIED'].includes(row.lifecycleIntent)) return result('RUNTIME_UNVERIFIED');
      if (localEnabled && (row.nodeUrl !== null || await manager.existsBy(SessionRestartOperation, { activeSession: id })))
        return result('JOB_FENCED');
      const jobs = await manager.getRepository(ProxyReconfigurationJob).findBy({ sessionId: id });
      if (
        jobs.some(
          j =>
            !['SUCCEEDED', 'SUPERSEDED'].includes(j.status) ||
            (!j.retirementVerifiedAt && (j.retirementRequired || j.action === 'STOP_ONLY')),
        )
      )
        return result('JOB_FENCED');
      if (jobs.length && (await hasUnfinishedProxyDeletion(manager, id))) return result('JOB_FENCED');
      const history = await manager
        .getRepository(SessionRuntimeAttempt)
        .find({ where: { sessionId: id }, order: { id: 'ASC' } });
      const open = history.filter(a => !a.retiredAt);
      if (
        !automatic &&
        !command &&
        open.length === 1 &&
        ['chromium-direct', 'managed-cdp', 'baileys'].includes(open[0].runtimeKind)
      )
        details.runtimeKind = open[0].runtimeKind;
      const candidate = await externalCandidate(manager, row, history, evidence);
      const isMissingProfile = localInspection?.verdict === 'PROFILE_MISSING_OWNER_DEAD';
      const previous = open[0];
      const stopped = row.lifecycleIntent === 'STOP';
      const localVerified = localEnabled && probedName === row.name &&
        localInspection?.ownerAlive === false && localInspection.browserRunning === false &&
        localInspection.browserCount === 0 && row.everStarted === true &&
        (localInspection.verdict === 'NO_BROWSER_OWNER_DEAD' && localInspection.profilePresent ||
          isMissingProfile && !localInspection.profilePresent);
      // Explicit STOP increments the generation once before attempting teardown.
      // Never consume an unrelated attempt, even when its lease has expired.
      const localCandidate = !candidate && localVerified && !ownerless && open.length === 1 &&
        (row.lifecycleIntent === 'RUN' || (stopped && !isMissingProfile)) &&
        previous.runtimeKind === 'chromium-direct' && previous.ownerId === row.nodeId &&
        previous.ownerId === 'runtime:' + previous.incarnation &&
        previous.proxyConfigVersion === row.proxyConfigVersion &&
        previous.lifecycleGeneration + (stopped ? 1 : 0) === row.lifecycleGeneration &&
        ['ACTIVE', 'RESERVED', 'RETIRING'].includes(previous.state) &&
        validDate(previous.reservedAt) && previous.reservedAt >= row.claimedAt! && previous.reservedAt <= now
          ? {
              attempt: previous,
              reference: 'chromium-direct-local:' + (command?.requestId ?? '00000000-0000-4000-8000-000000000000'),
              missingProfile: isMissingProfile,
            }
          : undefined;
      const canReconnect = !!(localVerified && !isMissingProfile && (localCandidate ||
        (open.length === 0 && (stopped || row.lifecycleIntent === 'RUN') &&
          history.length && history.every(a => a.runtimeKind === 'chromium-direct'))));
      if ((idle && !canReconnect) || (localEnabled && !localVerified)) return result('RUNTIME_UNVERIFIED');
      if (command?.reconnect && !canReconnect) throw conflict();
      const reviewedHistory = history.map(a => ({ ...a }));
      if (enabled && history.some(a => !a.retiredAt))
        recordRecovery(candidate ? 'evidence_matched' : 'evidence_missing');
      if (candidate) {
        candidate.attempt.retirementReference = candidate.reference;
        candidate.attempt.retiredAt = new Date(evidence!.finished);
        candidate.attempt.state = 'RETIRED';
      } else if (localCandidate) {
        localCandidate.attempt.retirementReference = localCandidate.reference;
        localCandidate.attempt.retiredAt = now;
        localCandidate.attempt.state = 'RETIRED';
      }
      if (!hasSafeCrashLineage(row, history)) return result('RUNTIME_UNVERIFIED');
      if (!automatic && stopped && (!canReconnect || (command && !command.reconnect))) return result('JOB_FENCED');
      const eligible = !candidate || mode === 'verified';
      if (canReconnect) {
        details.canReconnect = true;
        details.stopped = stopped;
        details.generation = row.lifecycleGeneration;
        details.proxyVersion = row.proxyConfigVersion;
      }
      const stamp = command?.revision.split('.')[0] ?? String(now.getTime());
      const digest = revision([
        stamp,
        actor,
        id,
        row.name,
        row.phone,
        row.nodeId,
        row.nodeUrl,
        row.claimedAt,
        row.leaseExpiresAt,
        row.status,
        row.lifecycleIntent,
        row.lifecycleGeneration,
        row.proxyConfigVersion,
        reviewedHistory,
        canReconnect,
        jobs
          .map(j => [j.id, j.status, j.action, j.retirementRequired, j.retirementVerifiedAt])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
        candidate?.bindings,
        evidence,
        localInspection,
      ]);
      if (!automatic && !command) return result('UNCHANGED', eligible, eligible ? stamp + '.' + digest : undefined);
      if (!eligible) return result('RUNTIME_UNVERIFIED');
      if (command) {
        const hash = command.revision.split('.')[1];
        const age = now.getTime() - Number(stamp);
        if (!Number.isFinite(age) || age < 0 || age > 120000 || hash !== digest) throw conflict();
      }
      if (busy?.()) throw conflict();
      const retiredTarget = candidate ?? localCandidate;
      if (retiredTarget) {
        const updated = await manager.update(
          SessionRuntimeAttempt,
          {
            id: retiredTarget.attempt.id,
            sessionId: id,
            ownerId: row.nodeId!,
            lifecycleGeneration: retiredTarget.attempt.lifecycleGeneration,
            proxyConfigVersion: row.proxyConfigVersion,
            state: reviewedHistory.find(a => a.id === previous.id)!.state,
            incarnation: retiredTarget.attempt.incarnation,
            retiredAt: IsNull(),
          },
          {
            state: 'RETIRED',
            retirementReference: retiredTarget.reference,
            retiredAt: retiredTarget.attempt.retiredAt,
          },
        );
        if (updated.affected !== 1) throw conflict();
      }
      const updated = await manager.update(
        Session,
        {
          id,
          nodeId: row.nodeId ?? IsNull(),
          claimedAt: row.claimedAt ?? IsNull(),
          leaseExpiresAt: row.leaseExpiresAt ?? IsNull(),
          nodeUrl: row.nodeUrl ?? IsNull(),
          status: row.status,
          everStarted: row.everStarted!,
          lifecycleIntent: row.lifecycleIntent,
          lifecycleGeneration: row.lifecycleGeneration,
          proxyConfigVersion: row.proxyConfigVersion,
        },
        {
          nodeId: null,
          claimedAt: null,
          leaseExpiresAt: null,
          nodeUrl: null,
          ...(localCandidate?.missingProfile ? { lifecycleIntent: 'STOP' as const } : {}),
          status:
            row.everStarted === false && row.status === SessionStatus.CREATED
              ? SessionStatus.CREATED
              : SessionStatus.DISCONNECTED,
        },
      );
      if (updated.affected !== 1) throw conflict();
      if (command || retiredTarget)
        await manager.insert(RecoveryOperation, {
          requestId: command?.requestId ?? randomUUID(),
          sessionId: id,
          actor,
          revision: command?.revision ?? digest,
          result: 'RECOVERED',
          completedAt: String(now.getTime()),
          evidence: JSON.stringify(
            localCandidate || canReconnect
              ? {
                  source: 'same_node_verified',
                  reconnect: !!command?.reconnect,
                  stopped,
                  verdict: localInspection!.verdict,
                  profilePresent: localInspection!.profilePresent,
                  browserRunning: localInspection!.browserRunning,
                  attempt: localCandidate?.attempt.id,
                  reference: localCandidate?.reference,
                  identity: localInspection!.identity,
                }
              : { exit: evidence, attempt: candidate?.attempt.id, reference: candidate?.reference },
          ),
        });
      external = !!candidate;
      if (localCandidate) details.localProbe = localInspection;
      return result('RECOVERED');
    });
    if (external) recordRecovery('external_recovered');
    return decision;
  }

  /** One bounded keyset page per tick; permanently fenced rows cannot starve later IDs.
   * Candidate reads are advisory only; each row is revalidated under the write lock. */
  async scanPage(onRecovered?: (id: string) => void): Promise<Partial<Record<CrashRecoveryResult, number>>> {
    if (this.scanning) return {};
    this.scanning = true;
    try {
      const after = this.cursor ? { id: MoreThan(this.cursor) } : {};
      const rows = await this.sessions.find({
        where: [
          { ...after, leaseExpiresAt: LessThan(new Date()) },
          { ...after, nodeId: IsNull(), claimedAt: IsNull(), leaseExpiresAt: IsNull(), status: In(ACTIVE) },
        ],
        select: { id: true },
        order: { id: 'ASC' },
        take: 64,
      });
      const counts: Partial<Record<CrashRecoveryResult, number>> = {};
      for (const row of rows) {
        const result = await this.recover(row.id);
        if (result === 'RECOVERED') onRecovered?.(row.id);
        counts[result] = (counts[result] ?? 0) + 1;
        this.cursor = row.id;
      }
      if (rows.length < 64) this.cursor = undefined;
      return counts;
    } finally {
      this.scanning = false;
    }
  }
}
