import { lifecycleEvent } from '../../common/services/logging/log-lifecycle';
import { LogLevel } from '../../common/services/logger.service';
import { Repository } from 'typeorm';
import type { SessionOwnershipService } from './session-ownership.service';
import type { SessionLeaseToken } from './strict-session-lease';
import { Session, SessionStatus } from './entities/session.entity';
import { EventsGateway } from '../events/events.gateway';
import { WebhookService } from '../webhook/webhook.service';
import { type createLogger } from '../../common/services/logger.service';

/**
 * The session-status fan-out extracted from SessionEngineLifecycle: persist the status, then
 * mirror it to WS clients and subscribed webhooks, de-duped. Plain class (NOT a NestJS provider —
 * the lifecycle's constructor signature is frozen by specs), built inside the lifecycle's
 * constructor. The de-dup Map is OWNED here; the lifecycle exposes a `lastDispatchedStatus`
 * getter alias returning it by reference (the liveCalls precedent) so the spec's `.set()` pokes
 * land on this exact instance, and keeps `updateStatus` as a public delegate so its 9 call sites
 * stay byte-identical. The method body below moved verbatim, which is why it reads
 * `this.sessionRepository` / `this.eventsGateway` / `this.webhookService` / `this.logger` against
 * the same-named fields assigned here.
 */
export class SessionStatusBroadcaster {
  // Last session.status value broadcast per session. Some engines signal one transition via BOTH
  // onStateChanged and a dedicated callback (onQRCode/onDisconnected), so this guards both the WS emit
  // and the webhook POST against firing the same status twice. Cleared on delete().
  readonly lastDispatchedStatus = new Map<string, SessionStatus>();
  // Serialize every status mutation by UUID. The engine is event-driven and some callers intentionally
  // do not await their write; without this queue a delayed QR/READY write can overtake DISCONNECTED.
  // A rejected write must not poison subsequent updates or strand the queue.
  private readonly pendingWrites = new Map<string, Promise<void>>();

  private readonly sessionRepository: Repository<Session>;
  private readonly eventsGateway: EventsGateway;
  private readonly webhookService: WebhookService;
  private readonly logger: ReturnType<typeof createLogger>;
  private readonly ownership?: SessionOwnershipService;

  constructor(deps: {
    sessionRepository: Repository<Session>;
    eventsGateway: EventsGateway;
    webhookService: WebhookService;
    logger: ReturnType<typeof createLogger>;
    ownership?: SessionOwnershipService;
  }) {
    this.sessionRepository = deps.sessionRepository;
    this.eventsGateway = deps.eventsGateway;
    this.webhookService = deps.webhookService;
    this.logger = deps.logger;
    this.ownership = deps.ownership;
  }

  /** Enqueue synchronously so invocation order, not database completion order, wins. */
  private enqueue(id: string, write: () => Promise<void>): Promise<void> {
    const previous = this.pendingWrites.get(id);
    // Run the first write immediately (preserves the INITIALIZING retirement fence's timing).
    const pending = previous ? previous.catch(() => undefined).then(write) : write();
    this.pendingWrites.set(id, pending);
    // Avoid an unhandled rejection from the cleanup continuation. Never remove a newer task.
    void pending.then(
      () => { if (this.pendingWrites.get(id) === pending) this.pendingWrites.delete(id); },
      () => { if (this.pendingWrites.get(id) === pending) this.pendingWrites.delete(id); },
    );
    return pending;
  }

  updateStatus(id: string, status: SessionStatus): Promise<void> {
    const token = this.ownership?.captureStrictLease?.(id);
    return this.enqueue(id, () => this.persistAndBroadcast(id, status, { status }, token));
  }

  /** Notify a committed worker STOP without overwriting a newer status or generation.
   * Best-effort delivery, not an outbox; the persisted session remains authoritative. */
  publishCommittedStop(id: string, lifecycleGeneration: number, proxyConfigVersion: number): Promise<void> {
    return this.enqueue(id, async () => {
      const row = await this.sessionRepository.findOneBy({id,lifecycleGeneration,proxyConfigVersion,
        lifecycleIntent:'STOP',status:SessionStatus.DISCONNECTED});
      if (!row) return;
      // Publish even if the preceding status was DISCONNECTED: the route may have changed.
      this.eventsGateway.emitSessionStatus(id,SessionStatus.DISCONNECTED);
      if (this.lastDispatchedStatus.get(id) !== SessionStatus.DISCONNECTED) {
        this.lastDispatchedStatus.set(id,SessionStatus.DISCONNECTED);
        void this.webhookService.dispatch(id,'session.status',{sessionId:id,status:SessionStatus.DISCONNECTED})
          .catch(() => this.logger.warn('Unable to dispatch committed proxy STOP',{sessionId:id}));
      }
    });
  }

  /** Keep READY identity/timestamps in the SAME per-session queue as status transitions. */
  updateReady(id: string, phone: string, pushName: string, stillCurrent?: () => boolean): Promise<void> {
    const token = this.ownership?.captureStrictLease?.(id);
    return this.enqueue(id, async () => {
      // The engine can retire while waiting for an earlier database write to settle.
      if (stillCurrent && !stillCurrent()) {
        lifecycleEvent(this.logger, LogLevel.DEBUG, 'session.status.write_skipped', 'updateReady', 'Stale READY write skipped', {
          sessionId: id, nextStatus: SessionStatus.READY, status: 'skipped', reasonCode: 'STALE_ENGINE',
        });
        return;
      }
      const at = new Date();
      await this.persistAndBroadcast(id, SessionStatus.READY, {
        status: SessionStatus.READY,
        phone,
        pushName,
        connectedAt: at,
        lastActiveAt: at,
      }, token);
    });
  }

  /** Used by permanent deletion so no old status mutation can land after parent-row removal. */
  async awaitIdle(id: string, timeoutMs?: number): Promise<void> {
    // Queue may have a previous rejected write: deletion must still be able to proceed.
    const pending = this.pendingWrites.get(id)?.catch(() => undefined);
    if (!pending || timeoutMs === undefined) {
      await pending;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('SESSION_STATUS_WRITE_PENDING')), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async persistAndBroadcast(
    id: string,
    status: SessionStatus,
    patch: Parameters<Repository<Session>['update']>[1],
    token?: SessionLeaseToken,
  ): Promise<void> {
    const previousBroadcastStatus = this.lastDispatchedStatus.get(id);
    const started = Date.now();
    try {
      const result = this.ownership?.strictMode
        ? {affected: await this.ownership.writeStrictStatus(token,patch,status === SessionStatus.DISCONNECTED) ? 1 : 0}
        : await this.sessionRepository.update(id, patch);
      const affected = result?.affected;
      lifecycleEvent(this.logger, affected === 0 ? LogLevel.WARN : LogLevel.INFO,
        affected === 0 ? 'session.status.write_no_match' : typeof affected === 'number' ? 'session.status.persisted' : 'session.status.write_returned', 'updateStatus',
        affected === 0 ? 'Status update matched no row' : 'Status update returned', {
          sessionId: id, nextStatus: status, previousBroadcastStatus,
          status: affected === 0 ? 'skipped' : 'succeeded', affectedRows: affected,
          rowCountKnown: typeof affected === 'number', elapsedMs: Math.max(0, Date.now() - started),
        });
      if (this.ownership?.strictMode && affected !== 1) return;
    } catch (error) {
      lifecycleEvent(this.logger, LogLevel.ERROR, 'session.status.write_failed', 'updateStatus', 'Status persistence failed', {
        sessionId: id, nextStatus: status, status: 'failed', reasonCode: 'STATUS_WRITE_FAILED',
        elapsedMs: Math.max(0, Date.now() - started),
      });
      throw error;
    }
    this.logger.debug(`Session status updated to ${status}`, {
      sessionId: id,
      status,
      action: 'status_update',
    });
    // Never publish a status before its database write settles.
    if (this.lastDispatchedStatus.get(id) !== status) {
      this.lastDispatchedStatus.set(id, status);
      this.eventsGateway.emitSessionStatus(id, status);
      void this.webhookService.dispatch(id, 'session.status', { sessionId: id, status });
    }
  }

  /** Drop the de-dup entry for a session — called from delete()'s committed-delete cleanup. */
  clear(id: string): void {
    this.lastDispatchedStatus.delete(id);
  }
}
