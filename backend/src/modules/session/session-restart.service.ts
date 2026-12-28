import { ConflictException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, IsNull } from 'typeorm';
import { SessionService } from './session.service';
import { Session, SessionStatus } from './entities/session.entity';
import { SessionRestartOperation as Op } from './entities/session-restart-operation.entity';
import { SessionRuntimeAttempt } from '../proxy/entities/session-runtime-attempt.entity';
import { ProxyReconfigurationJob } from '../proxy/entities/proxy-reconfiguration-job.entity';
import { withProxyMutationTransaction } from '../proxy/proxy-allocation-lock';
import { revision } from '../proxy/runtime-evidence';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/entities/audit-log.entity';

const RESTART_COOLDOWN_MS = 60_000;
const RESTART_REVIEW_TTL_MS = 120_000;
const SAFE_FAILURE_CODES = new Set([
  'PROXY_RETIREMENT_PENDING',
  'RESTART_STATE_CHANGED',
  'RETIREMENT_UNVERIFIED',
  'SESSION_DRAINING',
  'LIFECYCLE_BUSY',
  'PROXY_STOP_INTENT',
]);

function safeReason(error: unknown, fallback: string): string {
  const response = error instanceof HttpException ? error.getResponse() : undefined;
  const code = typeof response === 'object' && response !== null && 'code' in response
    ? (response as { code?: unknown }).code
    : undefined;
  return typeof code === 'string' && SAFE_FAILURE_CODES.has(code) ? code : fallback;
}

const conflict = () => new ConflictException({ code: 'RESTART_STATE_CHANGED', message: 'Check session status again.' });
const unverified = () => new ConflictException({ code: 'RETIREMENT_UNVERIFIED', message: 'Previous runtime closure could not be verified.' });
function receipt(op: Op) {
  return {
    operationId: op.requestId,
    state: op.state,
    active: !!op.activeSession,
    retryAt: Number(op.startedAt) + RESTART_COOLDOWN_MS,
    ...(op.reason ? { reason: op.reason } : {}),
    ...(op.replacement ? { replacement: op.replacement } : {}),
  };
}

@Injectable()
export class SessionRestartService {
  constructor(
    @InjectDataSource('data') private db: DataSource,
    private sessions: SessionService,
    private audit: AuditService,
  ) {}
  private async target(m: EntityManager, id: string, actor: string, stamp: string) {
    const target = this.sessions.restartTarget(id);
    if (!target || this.sessions.isProxyLifecycleBusy(id)) return;
    const row = await m.findOneBy(Session, { id });
    if (
      !row ||
      row.lifecycleIntent !== 'RUN' ||
      row.nodeId !== target.ownerId ||
      !row.leaseExpiresAt ||
      row.leaseExpiresAt <= new Date()
    )
      return;
    const attempt = await m.findOneBy(SessionRuntimeAttempt, {
      id: target.id,
      sessionId: id,
      ownerId: target.ownerId,
      lifecycleGeneration: row.lifecycleGeneration,
      proxyConfigVersion: row.proxyConfigVersion,
      state: 'ACTIVE',
      retiredAt: IsNull(),
    });
    if (!attempt) return;
    const jobs = await m.findBy(ProxyReconfigurationJob, { sessionId: id });
    if (
      jobs.some(
        j =>
          !['SUCCEEDED', 'SUPERSEDED'].includes(j.status) ||
          (!j.retirementVerifiedAt && (j.retirementRequired || j.action === 'STOP_ONLY')),
      )
    )
      return;
    return {
      owner: target.ownerId,
      predecessor: attempt.id,
      version: row.proxyConfigVersion,
      generation: row.lifecycleGeneration,
      revision:
        stamp +
        '.' +
        revision([
          actor,
          id,
          stamp,
          target.ownerId,
          attempt.id,
          row.claimedAt,
          row.lifecycleGeneration,
          row.proxyConfigVersion,
        ]),
    };
  }
  async review(id: string, actor: string) {
    const prior = await this.db.getRepository(Op).findOne({ where: { sessionId: id }, order: { startedAt: 'DESC' } });
    const target = await this.target(this.db.manager, id, actor, String(Date.now()));
    return { revision: target?.revision, operation: prior ? receipt(prior) : undefined };
  }
  async read(id: string, requestId: string) {
    const op = await this.db.getRepository(Op).findOneBy({ sessionId: id, requestId });
    if (!op) throw new NotFoundException();
    return receipt(op);
  }
  async submit(id: string, actor: string, cmd: { requestId: string; revision: string }) {
    const result = await withProxyMutationTransaction(this.db, async m => {
      const repo = m.getRepository(Op);
      const prior = await repo.findOneBy({ requestId: cmd.requestId });
      if (prior) {
        if (prior.actor !== actor || prior.sessionId !== id || prior.revision !== cmd.revision) throw conflict();
        return { op: prior, replay: true };
      }
      if (!cmd.revision || !/^[0-9]{13}[.][a-f0-9]{64}$/.test(cmd.revision)) throw conflict();
      const stamp = cmd.revision.split('.')[0];
      const target = await this.target(m, id, actor, stamp);
      const now = Date.now();
      if (!target || target.revision !== cmd.revision || now < Number(stamp) || now - Number(stamp) > RESTART_REVIEW_TTL_MS)
        throw conflict();
      const last = await repo.findOne({ where: { sessionId: id }, order: { startedAt: 'DESC' } });
      if (last) {
        const retryAt = Number(last.startedAt) + RESTART_COOLDOWN_MS;
        if (retryAt > now)
          throw new HttpException({ code: 'RESTART_COOLDOWN', retryAt, message: 'Restart cooldown active.' }, 429);
        if (last.activeSession) {
          if (
            last.owner === target.owner ||
            last.predecessor === target.predecessor ||
            !(await m.findOneBy(SessionRuntimeAttempt, { id: last.predecessor, sessionId: id, state: 'RETIRED' }))
              ?.retiredAt
          )
            throw conflict();
          await repo.update(last.requestId, {
            state: 'interrupted',
            reason: 'INTERRUPTED_RECONCILED',
            activeSession: null,
            finishedAt: String(now),
          });
        }
      }
      const op = repo.create({
        ...target,
        requestId: cmd.requestId,
        actor,
        sessionId: id,
        activeSession: id,
        startedAt: String(now),
        state: 'stopping',
        reason: null,
      });
      await repo.insert(op);
      return { op, replay: false };
    });
    if (!result.replay)
      void this.execute(result.op).catch(() => console.error('Session restart result persistence failed'));
    return receipt(result.op);
  }
  private async execute(op: Op) {
    const { sessionId: id, requestId } = op;
    let state: 'blocked' | 'failed' | 'connected' | 'pairing_required' | 'launched' = 'blocked';
    let reason: string | null = null;
    let replacement: string | null = null;
    try {
      await this.sessions.restartOwned(
        id,
        op.predecessor,
        op.generation,
        op.version,
        async () => {
          await withProxyMutationTransaction(this.db, async m => {
            const old = await m
              .getRepository(SessionRuntimeAttempt)
              .findOneBy({ id: op.predecessor, sessionId: id, state: 'RETIRED' });
            if (!old?.retiredAt) throw unverified();
            const updated = await m
              .getRepository(Op)
              .update({ requestId, activeSession: id }, { state: 'starting', reason: null });
            if (updated.affected !== 1) throw conflict();
          });
          state = 'failed';
        },
        async () => {
          await withProxyMutationTransaction(this.db, m =>
            m.getRepository(Op).update({ requestId, activeSession: id }, { state: 'verifying' }),
          );
        },
      );
      const next = this.sessions.restartTarget(id);
      if (!next || next.id === op.predecessor) {
        state = 'failed';
        reason = 'REPLACEMENT_MISSING';
      } else {
        replacement = next.id;
        const latest = await this.db.getRepository(Session).findOneBy({ id });
        if (latest?.status === SessionStatus.READY) {
          state = 'connected';
        } else if (latest && [SessionStatus.INITIALIZING, SessionStatus.QR_READY, SessionStatus.AUTHENTICATING].includes(latest.status)) {
          state = 'pairing_required';
        } else if (latest?.status === SessionStatus.FAILED) {
          state = 'failed';
          reason = 'START_NOT_READY';
        } else {
          state = 'launched';
        }
      }
    } catch (error) {
      /* A failed close never authorizes another launch. */
      reason = safeReason(error, state === 'failed' ? 'START_FAILED' : 'RETIREMENT_FAILED');
    }
    await withProxyMutationTransaction(this.db, m =>
      m.getRepository(Op).update(
        { requestId, activeSession: id },
        { activeSession: null, state, reason, replacement, finishedAt: String(Date.now()) },
      ),
    );
    try {
      await this.audit.logInfo(AuditAction.SESSION_RESTART_RESULT, {
        sessionId: id,
        metadata: { operationId: requestId, actorId: op.actor, outcome: state, ...(reason ? { reason } : {}) },
      });
    } catch {
      /* Audit persistence failure must not misreport a committed restart transition. */
    }
  }
}
