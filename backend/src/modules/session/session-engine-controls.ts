import { randomUUID } from 'node:crypto';
import { DurableSessionDeletion } from './durable-session-deletion';
import { isDeletionReservation } from './session-deletion-reservation';
import type { ProxyRestartAdmission } from '../proxy/proxy-restart-admission';
import type { SessionStartOrigin } from './session-start-origin';
import { RouteAttemptRetiredError } from '../proxy/proxy-resolver.service';
import { BadGatewayException, BadRequestException, HttpStatus, NotFoundException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Repository, DataSource, In, IsNull, type EntityManager } from 'typeorm';
import { resolveFeatureFlags } from '../../config/feature-flags';
import { withProxyMutationTransaction } from '../proxy/proxy-allocation-lock';
import { ProxyReconfigurationJob } from '../proxy/entities/proxy-reconfiguration-job.entity';
import { hasUnfinishedProxyDeletion } from '../proxy/proxy-operation.service';
import { SessionRuntimeAttempt } from '../proxy/entities/session-runtime-attempt.entity';
import { Session, SessionStatus } from './entities/session.entity';
import { SessionTombstone } from './entities/session-tombstone.entity';
import { MessageBatch, BatchStatus } from '../message/entities/message-batch.entity';
import { Webhook } from '../webhook/entities/webhook.entity';
import { Template } from '../template/entities/template.entity';
import { BaileysStoredMessage } from '../../engine';
import { EngineFactory } from '../../engine/engine.factory';
import type { IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { SessionErrorStore } from './session-error-store.service';
import { SessionRestrictionStore } from './session-restriction-store.service';
import { PresenceStore } from './presence-store.service';
import { LogLevel, type createLogger } from '../../common/services/logger.service';
import { HookManager } from '../../core/hooks';
import { SessionLifecycleFences } from './session-lifecycle-fences';
import { SessionStatusBroadcaster } from './session-status-broadcaster';
// The two pure config resolvers stay exported from the lifecycle module (its export surface is
// unchanged — session.service re-exports them from there), so this unit imports them back. The
// resulting import cycle is deferred-usage only — the bindings are read inside method bodies,
// never at module-eval time — which the CommonJS loader resolves safely.
import {
  resolveMaxConcurrentSessions,
  resolveReconnectConfig,
  type ReconnectState,
} from './session-engine-lifecycle.service';

/**
 * The deps + core call-ins SessionEngineControls needs from the lifecycle. Built ONCE in the
 * lifecycle's constructor. The dependency VALUES (sessionRepository … broadcaster) are captured at
 * construction — the same reads the pre-extraction code made of the lifecycle's readonly
 * constructor fields — while the shared state containers (stoppingSessions, reconnectStates,
 * stuckAuthRecoveryUsed, initializingSessions) are handed over BY REFERENCE, so this unit, the
 * lifecycle core, and every spec poking them through the lifecycle always observe the same
 * instances. The core call-ins (cancelReconnect … updateStatus) are deliberately NON-async
 * passthrough closures onto the lifecycle's live methods (the Task-1 delegate rule: an `async`
 * wrapper would adopt the inner promise and add settlement hops the retirement-race specs assert
 * against). `dataSource` is a LIVE closure — never a captured value — because specs replace the
 * lifecycle's dataSource on the instance after construction (logout-teardown-race.spec) and
 * delete()'s transaction must observe the current one at call time.
 */
export interface SessionEngineControlsHost {
  sessionRepository: Repository<Session>;
  engineFactory: EngineFactory;
  engines: EngineRegistry;
  sessionErrors: SessionErrorStore;
  sessionRestrictions: SessionRestrictionStore;
  presence: PresenceStore;
  hookManager: HookManager;
  configService?: ConfigService;
  logger: ReturnType<typeof createLogger>;
  /** LIVE closure — read at call time, never captured (specs replace lifecycle.dataSource at runtime). */
  dataSource(): DataSource;
  fences: SessionLifecycleFences;
  broadcaster: SessionStatusBroadcaster;
  cancelReconnect(id: string): void;
  initializeEngine(id: string, session: Session, restart?: ProxyRestartAdmission, savedReconnect?: boolean): Promise<void>;
  isSessionRetired(id: string): Promise<boolean>;
  purgeAuthDirsIfDeleted(id: string, name: string): Promise<void>;
  updateStatus(id: string, status: SessionStatus): Promise<void>;
  /** Ownership gate, same contract as SessionEngineWiringHost.ownsSession. */
  ownsSession(id: string): boolean;
  stoppingSessions: Set<string>;
  reconnectStates: Map<string, ReconnectState>;
  stuckAuthRecoveryUsed: Set<string>;
  initializingSessions: Set<string>;
  isTrackedEngine?(engine: IWhatsAppEngine): boolean;
  retireTracked?(id: string, engine: IWhatsAppEngine): Promise<boolean>;
  hasRuntimeLedger?(): boolean;
}

/**
 * The 7 public control verbs extracted from SessionEngineLifecycle: start/stop/logout/forceKill/
 * delete/shutdown/stopOrphanEngines, plus the private findOne-or-404 requireSession. Plain class
 * (NOT a NestJS provider — the lifecycle's constructor signature is frozen by specs), built inside
 * the lifecycle's constructor; the lifecycle keeps all 7 verbs as one-line NON-async delegates, so
 * SessionService's public API path and every spec calling the verbs on the lifecycle stay
 * byte-identical. The dependency values and shared state containers are assigned to same-named
 * fields (by reference), so the method bodies below read like the inline originals; every former
 * core call-in (`this.cancelReconnect`, `this.initializeEngine`, `this.isSessionRetired`,
 * `this.purgeAuthDirsIfDeleted`, `this.updateStatus`) goes through `host`, the fences through the
 * `fences` unit, and delete()'s transaction reads `this.host.dataSource()` — the LIVE closure — at
 * call time. Method bodies and their comments/docstrings moved verbatim.
 */
export class SessionEngineControls {
  private readonly offlineDeleteOwner = 'runtime:' + randomUUID();
  private readonly sessionRepository: Repository<Session>;
  private readonly engineFactory: EngineFactory;
  private readonly engines: EngineRegistry;
  private readonly sessionErrors: SessionErrorStore;
  private readonly sessionRestrictions: SessionRestrictionStore;
  private readonly presence: PresenceStore;
  private readonly hookManager: HookManager;
  private readonly configService?: ConfigService;
  private readonly logger: ReturnType<typeof createLogger>;
  private readonly fences: SessionLifecycleFences;
  private readonly broadcaster: SessionStatusBroadcaster;
  private readonly stoppingSessions: Set<string>;
  private readonly reconnectStates: Map<string, ReconnectState>;
  private readonly stuckAuthRecoveryUsed: Set<string>;
  private readonly initializingSessions: Set<string>;

  constructor(private readonly host: SessionEngineControlsHost) {
    this.sessionRepository = host.sessionRepository;
    this.engineFactory = host.engineFactory;
    this.engines = host.engines;
    this.sessionErrors = host.sessionErrors;
    this.sessionRestrictions = host.sessionRestrictions;
    this.presence = host.presence;
    this.hookManager = host.hookManager;
    this.configService = host.configService;
    this.logger = host.logger;
    this.fences = host.fences;
    this.broadcaster = host.broadcaster;
    this.stoppingSessions = host.stoppingSessions;
    this.reconnectStates = host.reconnectStates;
    this.stuckAuthRecoveryUsed = host.stuckAuthRecoveryUsed;
    this.initializingSessions = host.initializingSessions;
  }

  /** findOne-or-404 with the runtime-state projection, mirroring SessionService.findOne. */
  private async requireSession(id: string): Promise<Session> {
    const session = await this.sessionRepository.findOne({ where: { id } });
    if (!session) {
      throw new NotFoundException(`Session with id '${id}' not found`);
    }
    return this.sessionRestrictions.attachTo(this.sessionErrors.attachTo(session));
  }

  async start(id: string, origin: SessionStartOrigin = 'INTERNAL', restart?: ProxyRestartAdmission): Promise<Session> {
    if (restart && origin !== 'RECONCILE') throw new RouteAttemptRetiredError();
    this.logger.event(LogLevel.INFO, 'session.command.start_requested', 'start', 'Session start requested', { sessionId: id });
    // Reserve the slot SYNCHRONOUSLY at entry — before even the requireSession await. Two
    // near-simultaneous start() calls must not both pass the check and orphan an engine (the has()
    // -> engines.set() window spans the awaited hook below), and the infra import pre-flight
    // (getActiveSessionIds) must see an in-flight start during the findOne round-trip too: registered
    // only after the row read, a start would be invisible in that window and a stopOrphans import
    // could DELETE the session row while an engine for it is being created. The finally clears the
    // reservation on success AND failure so a failed start never wedges at "already starting".
    if (this.initializingSessions.has(id)) {
      throw new BadRequestException('Session is already starting');
    }
    this.initializingSessions.add(id);

    try {
      const session = await this.requireSession(id);
      // STOP is never cleared by a local start mark. Phase 9 supplies verified retirement and
      // an authorized STOP -> RUN transition. Until then even explicit starts fail closed.
      if (session.lifecycleIntent === 'STOP') throw new ConflictException({ code: 'PROXY_STOP_INTENT', origin });
      if (origin === 'RECONCILE' && !restart) throw new RouteAttemptRetiredError();

      if (this.engines.has(id)) {
        throw new BadRequestException('Session is already started');
      }
      const maxConcurrentSessions = resolveMaxConcurrentSessions(this.configService);
      if (maxConcurrentSessions !== null) {
        // Count each OTHER session once. A session mid-initialization is transiently in BOTH
        // `engines` (set at the start of initializeEngine) and `initializingSessions` (until
        // start()'s finally), so summing the two sizes would double-count it; and `id` itself is
        // already reserved in `initializingSessions` (added at entry), so it must not count
        // against the cap it is being checked against.
        const activeIds = new Set<string>(this.engines.activeIds());
        activeIds.delete(id);
        if (activeIds.size >= maxConcurrentSessions) {
          throw new BadRequestException(`Maximum concurrent sessions reached (${maxConcurrentSessions})`);
        }
      }

      // Credential-teardown fence — runs IMMEDIATELY after the read-only session read + duplicate/cap
      // checks and BEFORE any lifecycle mutation (stop-mark clear, hook, reconnect-state, engine
      // creation, recovery-budget reset) or auth-dir access. A logout teardown that lost its deadline
      // race is still running and ends in an fs.rm of this session's on-disk profile — the same path
      // initializeEngine is about to populate. The fence is keyed by session NAME (the auth-dir key)
      // and FAIL CLOSED: a still-wedged teardown could still rm a fresh profile under this name, so
      // refuse with a retryable 409 instead of proceeding. On a 409, no lifecycle state is touched
      // (the stop mark, reconnect timer, engine, last status/error, and recovery budget are left as
      // they were) — start() simply did not happen. The one transient exception is the
      // initializingSessions reservation added synchronously at start() entry: its finally removes it
      // again, so a refused start does not leave a false "already starting" mark behind (briefly held).
      await this.fences.awaitPendingTeardown(session.name);

      // A fresh start intentionally (re-)creates the engine — clear any stale stop/delete mark.
      this.stoppingSessions.delete(id);

      // Cancel any reconnect timer a prior failed executeReconnect left pending, BEFORE the awaited
      // session:starting hook and engine init — otherwise the stale timer can fire during that I/O
      // and destroy/replace the engine this start() is about to create (or orphan the Chromium
      // process). Idempotent: a no-op when no reconnect state exists (the common fresh-start case).
      this.host.cancelReconnect(id);

      // Execute hook before starting
      await this.hookManager.execute(
        'session:starting',
        { sessionId: id },
        {
          sessionId: id,
          source: 'SessionService',
        },
      );

      // Initialize reconnect state from the (untrusted) opaque session.config — coerced + clamped
      // so a poisoned value can't drive a NaN/immediate-relaunch storm or an unbounded loop.
      const { maxAttempts, baseDelay } = resolveReconnectConfig(session.config);
      this.reconnectStates.set(id, { attempts: 0, timer: null, maxAttempts, baseDelay });

      // An accepted top-level start() re-arms the stuck-auth recovery budget: every fence above
      // (duplicate-start, cap, credential-teardown) passed, so this is a deliberate, operator-initiated
      // (re)start — not an automatic reconnect. The budget is hoisted to the session so an automatic
      // reconnect can't reset it per generation; only a fresh top-level episode may spend it again.
      // Boot auto-start reaches here through this same method, so it re-arms too.
      this.stuckAuthRecoveryUsed.delete(id);

      try {
        if (origin === 'SAVED_RECONNECT') await this.host.initializeEngine(id, session, undefined, true);
        else if (restart) await this.host.initializeEngine(id, session, restart);
        else await this.host.initializeEngine(id, session);
      } catch (err) {
        // engine.initialize() failed AFTER the engine was registered (initializeEngine sets it before
        // initializing). Evict + tear it down so the session doesn't wedge at "already started" with a
        // leaked Chromium/socket permanently holding a concurrency slot. initializingSessions serializes
        // start(), so the engine in the map here is the one this start just created.
        //
        // Use forceDestroy(), not destroy(): initialize() failing usually means the underlying
        // browser/CDP connection is already broken (e.g. a "Target closed" crash mid-injection), so
        // a graceful destroy() has nothing live to talk to — it can only time out via
        // teardownEngineSafely's race, after which the orphaned Chromium process is never actually
        // killed. forceDestroy() SIGKILLs the OS process directly, the same recovery force-kill uses
        // for a wedged engine, which is exactly the state this catch block is handling.
        const orphan = this.engines.getRetained(id);
        if (orphan) {
          this.sessionErrors.set(id, err instanceof Error ? err.message : String(err));
          if (this.host.isTrackedEngine?.(orphan)) {
            // Failed or still-running initialization must retain its exact handle and obligation.
            await this.host.retireTracked!(id,orphan).catch(() => undefined);
          } else {
            this.engines.delete(id);
            await this.fences.teardownEngineSafely(id, orphan, e => e.forceDestroy(), 'force-destroy');
          }
          // Fenced on ownership like the engine callbacks: initializeEngine can await a slow
          // Chromium launch for minutes, and this node's lease can lapse and be taken over inside
          // that window. FAILED is excluded from the boot reset AND from the takeover sweep, so
          // writing it onto a row a peer now owns strands the session on every node.
          if (!(err instanceof RouteAttemptRetiredError) && this.host.ownsSession(id)) {
            await this.host.updateStatus(id, SessionStatus.FAILED).catch(() => undefined);
          }
        }
        // Drop the reconnect state this start() armed up front: no engine was registered, so
        // nothing will ever fire it, and leaving it behind is dead state a later liveness check
        // would have to reason about. A retry builds its own.
        this.host.cancelReconnect(id);
        throw err;
      }

      // A stop()/delete() may have landed while we awaited engine.initialize() — if so, tear down the
      // engine we just registered so the session isn't resurrected to READY (mirrors the post-init
      // guard in executeReconnect; initialize()'s callbacks can also fire async after this returns).
      // delete() clears its teardown mark before this slow init resolves, so re-check the session row
      // exists, not just the mark; the requireSession below then surfaces a deleted session as NotFound.
      if (await this.host.isSessionRetired(id)) {
        const resurrected = this.engines.getRetained(id);
        if (resurrected) {
          if (!(this.host.isTrackedEngine?.(resurrected) && await this.host.retireTracked!(id,resurrected))) {
            await this.fences.teardownEngineSafely(id, resurrected, e => e.destroy(), 'destroy');
            this.engines.deleteIfLive(id, resurrected);
          }
        }
        // A delete() that raced this start purged the on-disk auth dirs BEFORE this init re-created
        // them — purge again so the window leaves no credential residue behind (no-op for a stop()).
        await this.host.purgeAuthDirsIfDeleted(id, session.name);
      }
      return this.requireSession(id);
    } finally {
      this.initializingSessions.delete(id);
    }
  }

  async stop(id: string): Promise<Session> {
    this.logger.event(LogLevel.INFO, 'session.command.stop_requested', 'stop', 'Session stop requested', { sessionId: id });
    const session = await this.requireSession(id);

    // Mark as tearing down BEFORE cleanup so an in-flight reconnect can't resurrect it.
    this.stoppingSessions.add(id);
    // Cancel any reconnection attempts
    this.host.cancelReconnect(id);

    // Disconnect the engine — time-bounded + isolated so a stuck socket can't wedge the stop; the
    // Map is reconciled regardless. (The stop mark is intentionally left set, matching the prior
    // behaviour: a later start() clears it; it guards against a late reconnect resurrecting the id.)
    const engine = this.engines.getRetained(id);
    if (engine) {
      // Await THIS engine's in-flight INITIALIZING write before teardown / the final DISCONNECTED
      // write so a delayed pre-initialize status update can never settle after the retirement and
      // become the last persisted status. Identity-checked: only the captured engine's promise.
      await this.fences.awaitInitialStatus(id, engine);
      let tornDown = await this.fences.teardownEngineSafely(id, engine, e => e.disconnect(), 'disconnect');
      if (!tornDown) {
        // The graceful disconnect threw or timed out, so the engine may be half-attached (a leaked
        // Chromium process or a live socket). Escalate to the hard kill — the same forceDestroy()
        // forceKill() uses for a wedged engine — before reporting the stop.
        this.logger.warn(`Graceful disconnect failed for session ${session.name}; escalating to force-destroy`, {
          sessionId: id,
          action: 'stop_escalate_force_destroy',
        });
        tornDown = await this.fences.teardownEngineSafely(id, engine, e => e.forceDestroy(), 'force-destroy');
      }
      // Reconciled regardless of the outcome: a wedged engine must not keep holding a concurrency
      // slot or read as "already started" to a later start().
      this.engines.deleteIfLive(id, engine);
      if (!tornDown) {
        // The hard kill failed too, so the engine's process may still be alive. Local state is
        // settled (Map reconciled, status DISCONNECTED — mirroring logout()'s incomplete path), but
        // the stop is reported as incomplete instead of claimed clean: a retryable 502 with a stable
        // code, and no success log (the controller audits SESSION_STOPPED only after this resolves).
        await this.host.updateStatus(id, SessionStatus.DISCONNECTED);
        this.logger.event(LogLevel.ERROR, 'session.browser.stop_incomplete', 'stop',
          'Session stopped locally but the engine did not finish teardown', {
            sessionId: id, status: 'failed', reasonCode: 'SESSION_STOP_INCOMPLETE',
          });
        throw new BadGatewayException({
          statusCode: HttpStatus.BAD_GATEWAY,
          message:
            'Session was stopped locally, but the engine teardown did not complete — the engine ' +
            'process may still be running. Retry the stop; restart the node to reap a leaked process.',
          error: 'Bad Gateway',
          code: 'SESSION_STOP_INCOMPLETE',
        });
      }
    }

    this.logger.log(`Session stopped: ${session.name}`, {
      sessionId: id,
      action: 'stop',
    });
    await this.host.updateStatus(id, SessionStatus.DISCONNECTED);
    return this.requireSession(id);
  }

  /**
   * Log out of WhatsApp — attempts an engine-native unlink of this device, then tears the session
   * down locally regardless of the unlink outcome.
   *
   * Differs from stop() in the one way that matters to a user: logout() asks WhatsApp to remove the
   * companion device, so a completed unlink eventually makes the entry disappear from the account
   * holder's Linked Devices list. stop() and delete() only release things locally (delete also
   * purges the on-disk auth dirs).
   *
   * Completion (HTTP 200) means the engine-native unlink operation completed AND the required local
   * credential cleanup completed — for Baileys, a valid companion identity, an acknowledged
   * `remove-companion-device` IQ response, and removal of the on-disk auth dir; for whatsapp-web.js,
   * `Client.logout()` including `LocalAuth.logout()` settled. 200 is NOT an independent observation
   * that the handset UI no longer shows the linked device — only the linked-device canary observes
   * that, and the dashboard must not claim otherwise.
   *
   * Must run while the engine is still live — logout is a network round-trip to WhatsApp, so it
   * cannot be performed after destroy()/forceDestroy(). Mirrors stop()'s lifecycle otherwise
   * (stop-mark + cancel-reconnect + bounded, isolated teardown + Map reconciliation).
   *
   * Requires a started session: with no engine loaded there is nothing to send the unlink through,
   * so the request is rejected with 400 rather than reporting an unlink that never happened. A 400
   * does NOT change the row. To just release a stopped session locally, use stop()/delete().
   *
   * Throws a retryable BadGatewayException (502) carrying a stable `code: 'SESSION_LOGOUT_INCOMPLETE'`
   * when an accepted engine-backed attempt stopped locally but the unlink operation did NOT complete
   * — no identity/no send, no IQ acknowledgement, timeout/transport error, OR local credential
   * cleanup failure. After EVERY engine-backed attempt (200 OR 502) the session is torn down locally
   * (map reconciled, status DISCONNECTED) and `phone` is cleared so the boot auto-start does not
   * resurrect the session into an uncertain/invalid credential state. No success audit is written on
   * the 502 path (the controller audits SESSION_LOGGED_OUT only after the service resolves). The
   * operator can start the session and retry the logout.
   */
  async logout(id: string): Promise<Session> {
    this.logger.event(LogLevel.INFO, 'session.command.logout_requested', 'logout', 'Session logout requested', { sessionId: id });
    const session = await this.requireSession(id);
    const engine = this.engines.getRetained(id);

    if (!engine) {
      throw new BadRequestException('Session is not started. Call POST /sessions/:sessionId/start first.');
    }

    // Mark as tearing down BEFORE cleanup so an in-flight reconnect can't resurrect it.
    this.stoppingSessions.add(id);
    // Cancel any reconnection attempts
    this.host.cancelReconnect(id);

    // Await THIS engine's in-flight INITIALIZING write before teardown / the final DISCONNECTED
    // write so a delayed pre-initialize status update can never settle after the retirement.
    await this.fences.awaitInitialStatus(id, engine);
    // The credential fence is keyed by session NAME (the auth-dir key). Captured immutably here so a
    // raw logout that outlives its deadline race is tracked under the right name even if the row is
    // later deleted/recreated.
    const unlinked = await this.fences.teardownEngineSafely(id, engine, e => e.logout(), 'logout', session.name);
    this.engines.deleteIfLive(id, engine);
    await this.host.updateStatus(id, SessionStatus.DISCONNECTED);

    if (!unlinked) {
      this.logger.warn(`Session stopped locally but the logout operation did not complete: ${session.name}`, {
        sessionId: id,
        action: 'logout_incomplete',
      });
      // The local teardown already ran (map reconciled, status DISCONNECTED), but the unlink operation
      // did not complete. Clear `phone` AFTER the attempt and BEFORE throwing so the boot auto-start
      // does not resurrect the session into a credential state that can no longer reach READY — the
      // local credentials were torn down, so re-entering auto-start would only wedge it. The retryable
      // 502 carries a stable machine code so the dashboard can branch on origin without guessing from
      // the status/message; no success audit is written on this path.
      await this.sessionRepository.update(id, { phone: null });
      throw new BadGatewayException({
        statusCode: HttpStatus.BAD_GATEWAY,
        message:
          'Session was stopped locally, but the logout operation is incomplete — the device may ' +
          'still be linked. Start the session and retry the logout.',
        error: 'Bad Gateway',
        code: 'SESSION_LOGOUT_INCOMPLETE',
      });
    }

    // A completed engine-backed unlink wipes the stored credentials, so this session can never
    // reach READY again without a fresh QR/pairing. Clear `phone` to take it out of the boot
    // auto-start query (phone IS NOT NULL) instead of resurrecting it into a QR it can never pass
    // on every restart. onReady rewrites it on the next successful link.
    await this.sessionRepository.update(id, { phone: null });

    this.logger.log(`Session logged out: ${session.name}`, {
      sessionId: id,
      action: 'logout',
    });
    return this.requireSession(id);
  }

  /**
   * Force-recover a stuck session: SIGKILL its engine's own resources (a wedged Chromium for the
   * whatsapp-web.js engine) and tear it down, even when a normal stop()/delete() can't because the
   * engine is hung. Mirrors stop()'s lifecycle (stop-mark + cancel-reconnect + bounded, isolated
   * teardown + Map reconciliation) but uses the engine's forceDestroy().
   */
  async forceKill(id: string): Promise<Session> {
    this.logger.event(LogLevel.WARN, 'session.command.force_kill_requested', 'forceKill', 'Session forced teardown requested', { sessionId: id });
    const session = await this.requireSession(id);
    const engine = this.engines.getRetained(id);

    // No live engine means there is nothing to SIGKILL. Resolving would let the controller write a
    // SESSION_FORCE_KILLED audit row for a kill that never happened — mirror logout()'s not-started
    // refusal. A wedged engine torn down earlier is reaped by the next start()'s orphan sweep (and
    // by process exit), not by force-kill.
    if (!engine) {
      throw new BadRequestException('Session is not started. Call POST /sessions/:sessionId/start first.');
    }

    // Mark as tearing down BEFORE cleanup so an in-flight reconnect can't resurrect it.
    this.stoppingSessions.add(id);
    this.host.cancelReconnect(id);

    // Await THIS engine's in-flight INITIALIZING write before teardown / the final DISCONNECTED
    // write so a delayed pre-initialize status update can never settle after the retirement.
    await this.fences.awaitInitialStatus(id, engine);
    const tornDown = await this.fences.teardownEngineSafely(id, engine, e => e.forceDestroy(), 'force-destroy');
    this.engines.deleteIfLive(id, engine);
    if (!tornDown) {
      await this.host.updateStatus(id, SessionStatus.DISCONNECTED);
      this.logger.event(LogLevel.ERROR, 'session.browser.force_kill_incomplete', 'forceKill',
        'Forced engine teardown could not be verified', {
          sessionId: id, status: 'failed', reasonCode: 'SESSION_STOP_INCOMPLETE',
        });
      throw new BadGatewayException({
        statusCode: HttpStatus.BAD_GATEWAY,
        message: 'Forced browser teardown did not complete; profile ownership may still be held.',
        error: 'Bad Gateway',
        code: 'SESSION_STOP_INCOMPLETE',
      });
    }

    this.logger.warn(`Session force-killed: ${session.name}`, {
      sessionId: id,
      action: 'force_kill',
    });
    await this.host.updateStatus(id, SessionStatus.DISCONNECTED);
    return this.requireSession(id);
  }

  async delete(id: string, durable?: DurableSessionDeletion): Promise<void> {
    this.logger.event(LogLevel.INFO, 'session.command.delete_requested', 'delete', 'Session deletion requested', { sessionId: id });
    let session = await this.requireSession(id);
    if (!durable && session.assignedProxyId != null) {
      if (session.everStarted !== false ||
          !resolveFeatureFlags(this.configService).proxyRegistry) {
        throw new ConflictException({code:'PROXY_RETIREMENT_NOT_READY'});
      }
      // Keep the binding and capacity reserved until credential cleanup and DB removal succeed.
      durable = new DurableSessionDeletion(this.host.dataSource(),this.offlineDeleteOwner,true);
    }
    if (!durable && isDeletionReservation(session.nodeId)) throw new ConflictException({code:'SESSION_DELETION_FENCED'});

    // FENCE #1 — fail-fast on an ALREADY-PENDING credential teardown for this session NAME, BEFORE
    // any lifecycle mutation. A logout teardown that lost its deadline race is still running and ends
    // in an fs.rm of this session's on-disk auth dir (keyed by name). Releasing the name via the DB
    // delete below while that rm is live would let a recreated session under the same name race the
    // stale rm. The fence is keyed by session NAME and fails CLOSED (409). On a 409 NOTHING else runs:
    // no stop mark, no reconnect cancel, no engine teardown, no state cleanup — delete() simply did
    // not happen, and the entry stays reserved.
    await this.fences.awaitPendingTeardown(session.name);

    // Mark as tearing down BEFORE cleanup so an in-flight reconnect can't resurrect it.
    this.stoppingSessions.add(id);
    // Cancel any reconnection attempts
    this.host.cancelReconnect(id);

    // Set only after the transaction actually removes the parent row. lastDispatchedStatus /
    // sessionErrors (and the recovery budget, Task 8) are cleared ONLY on a committed delete; a
    // rejected 409 from fence #2 leaves them intact (the session still exists).
    let parentDeleted = false;

    try {
      // Stop engine if running — time-bounded + isolated so a stuck Chromium can't wedge the delete;
      // the Map is reconciled and the DB removal proceeds regardless of the outcome. Use forceDestroy()
      // (SIGKILL) rather than a graceful destroy(): the session is being removed permanently, so there is
      // no session state worth saving, and a wedged Chromium must be reaped, not left to time out.
      const engine = this.engines.getRetained(id);
      if (durable && (engine || this.initializingSessions.has(id))) throw new ConflictException({code:'LIFECYCLE_BUSY'});
      if (engine) {
        // Await THIS engine's in-flight INITIALIZING write before teardown and the parent-row
        // deletion below, so a delayed pre-initialize status update can never settle after the row
        // is gone (delete cannot be followed by a late status write). Identity-checked.
        await this.fences.awaitInitialStatus(id, engine);
        await this.fences.teardownEngineSafely(id, engine, e => e.forceDestroy(), 'force-destroy');
        this.engines.deleteIfLive(id, engine);
      }

      // FENCE #2 — immediately after the current engine is evicted, BEFORE the session:deleted hook
      // and the DB transaction. A logout that started concurrently AFTER fence #1 but captured this
      // engine before eviction registers its destructive promise synchronously (via the engine's
      // onCredentialTeardownStarted callback), so this fence sees it and refuses — the row/name stay
      // reserved and the transaction does not run. After eviction a NEW logout can't create a
      // destructive promise (no live engine); one that already captured the engine is observed here.
      //
      // Unlike fence #1, a refusal HERE leaves the row behind with its engine already destroyed, so
      // the persisted status would keep reading whatever it was (READY, authenticating, …) for a
      // session that can no longer answer anything. Reconcile it to DISCONNECTED before propagating
      // the 409 — the retry the message asks for should not have to look past a status that lies.
      // Fence #1 needs none of this: nothing has run there yet, so its status is still accurate.
      // Best-effort: a failed status write must not mask the 409 the caller has to act on.
      try {
        await this.fences.awaitPendingTeardown(session.name);
      } catch (fenceError) {
        if (engine) {
          await this.host.updateStatus(id, SessionStatus.DISCONNECTED).catch(() => undefined);
        }
        throw fenceError;
      }

      // Drain ALL queued status writes before removing the row. A detached QR/READY/FAILED write
      // must not race the transaction or re-emit a deleted session's status afterwards.
      await this.broadcaster.awaitIdle(id);

      const flags = resolveFeatureFlags(this.configService);
      const source = this.host.dataSource();
      const requireLedger = this.host.hasRuntimeLedger?.() === true;
      const locked = !!durable || requireLedger || flags.proxyRegistry || flags.proxyAllocation || flags.proxyMutations;
      // The committed reservation spans filesystem I/O without holding a SQL transaction.
      // A crash leaves the name and binding reserved indefinitely, not eligible for Start.
      if (durable) session = await durable.reserve(id,session.name);
      const assertRemovalCurrent = async (manager: EntityManager) => {
        if (durable) return durable.assertCurrent(manager,session);
        const current = await manager.getRepository(Session).findOneBy({id});
        if (!current || current.assignedProxyId != null || current.name !== session.name ||
            current.lifecycleGeneration !== session.lifecycleGeneration || current.proxyConfigVersion !== session.proxyConfigVersion)
          throw new ConflictException({code:'LIFECYCLE_BUSY'});
        const pending = await manager.getRepository(ProxyReconfigurationJob).existsBy([
          {sessionId:id,retirementRequired:true,retirementVerifiedAt:IsNull()},
          {sessionId:id,action:'STOP_ONLY',retirementVerifiedAt:IsNull()},
        ]);
        if (pending || await hasUnfinishedProxyDeletion(manager,id)) throw new ConflictException({code:'PROXY_RETIREMENT_PENDING'});
        if (requireLedger && await manager.getRepository(SessionRuntimeAttempt).existsBy({sessionId:id,retiredAt:IsNull()}))
          throw new ConflictException({code:'RUNTIME_ATTEMPT_UNVERIFIED'});
      };
      // Do not first discover a conflicting binding or obligation after destructive purge.
      if (locked) await withProxyMutationTransaction(source,assertRemovalCurrent);
      if (durable && (this.engines.getRetained(id) || this.initializingSessions.has(id)))
        throw new ConflictException({code:'LIFECYCLE_BUSY'});

      // DB removal is NOT best-effort: a genuine failure must surface (500) rather than be swallowed.
      // Filesystem purge already completed; a DB failure leaves the row reserved but may require
      // fresh pairing if this operation is retried. Never restore purged credentials from backups.
      // Delete only true Session-owned configuration/runtime rows explicitly, in one transaction,
      // children before the parent. Message and MessageBatch are intentionally NOT deleted here:
      // both are durable historical records whose scalar sessionId remains provenance after the live
      // Session row is gone. Their database FKs are removed by the corresponding corrective migration.
      //
      // webhooks/templates/baileys_stored_messages (and automation_rules) DO declare an ON DELETE
      // CASCADE FK that fires on BOTH engines — better-sqlite3 defaults `foreign_keys` ON and TypeORM's
      // driver re-asserts it at connection creation — so their explicit deletes are belt-and-braces
      // rather than required; they stay because depending on a pragma neither this file nor a test pins
      // is a thinner guarantee than an explicit delete, and the ordering mirrors the restore path's
      // explicit-clear.
      // Fail CLOSED while the database still reserves session.name. If any auth directory
      // cannot be fully removed, report an incomplete delete and keep the parent row so a
      // same-name create cannot silently reopen stale WhatsApp credentials.
      try {
        await this.engineFactory.purgeSessionData(session.name);
      } catch (error) {
        this.logger.error('Session deletion halted: credential purge is incomplete',
          error instanceof Error ? error.message : String(error),
          { sessionId: id, action: 'session_delete_purge_failed' });
        // FAILED prevents the boot auto-start sweep from recreating a partially purged profile.
        // A durable purge reservation already blocks Start and must remain retryable.
        if (!durable) await this.host.updateStatus(id, SessionStatus.FAILED).catch(() => undefined);
        throw new BadGatewayException({
          statusCode: HttpStatus.BAD_GATEWAY,
          message: 'Session credentials could not be removed securely. The session name remains reserved. Retry deletion after fixing filesystem access.',
          error: 'Bad Gateway',
          code: 'SESSION_CREDENTIAL_PURGE_FAILED',
        });
      }

      // Notify plugins only AFTER credential purge succeeded; the session DB row is still present
      await this.hookManager.execute(
        'session:deleted',
        {
          id: session.id,
          name: session.name,
          phone: session.phone,
          pushName: session.pushName,
        },
        {
          sessionId: id,
          source: 'SessionService',
        },
      );

      const removeSessionRows = async (manager: EntityManager) => {
        /*
         * Snapshot the durable identity BEFORE removing the live Session row. `save` intentionally
         * behaves as an upsert on the sessionId primary key: if an old tombstone exists after a
         * restore/re-import cycle, the newest deletion replaces its owner/name/deletedAt atomically.
         */
        await manager.save(
          SessionTombstone,
          manager.create(SessionTombstone, {
            sessionId: session.id,
            name: session.name,
            ownerTeamLeaderId: session.ownerTeamLeaderId ?? null,
            deletedAt: new Date(),
          }),
        );

        /*
         * A batch is durable history, but an in-flight batch cannot remain actionable after its
         * engine/session is retired. Preserve the row while transitioning only non-terminal batches
         * to CANCELLED. Reconcile the progress counters and strip inline base64 payloads now that the
         * batch can never resume. BulkMessageService also checks EngineRegistry identity between
         * items, closing the concurrent runner window after the engine was evicted above.
         */
        const activeBatches = await manager.find(MessageBatch, {
          where: {
            sessionId: id,
            status: In([BatchStatus.PENDING, BatchStatus.PROCESSING]),
          },
        });

        for (const batch of activeBatches) {
          batch.status = BatchStatus.CANCELLED;
          batch.completedAt = new Date();

          if (batch.progress) {
            batch.progress.cancelled = (batch.progress.cancelled ?? 0) + (batch.progress.pending ?? 0);
            batch.progress.pending = 0;
          }

          for (const message of batch.messages ?? []) {
            for (const key of ['image', 'video', 'audio', 'document']) {
              const media = message.content[key] as { base64?: unknown } | undefined;
              if (media && typeof media === 'object' && 'base64' in media) {
                delete media.base64;
              }
            }
          }

          await manager.save(batch);
        }

        await manager.delete(Webhook, { sessionId: id });
        await manager.delete(Template, { sessionId: id });
        await manager.delete(BaileysStoredMessage, { sessionId: id });
        await manager.remove(session);
      };
      if (locked) {
        await withProxyMutationTransaction(source, async manager => {
          const current = await assertRemovalCurrent(manager);
          if (current) session = current;
          await removeSessionRows(manager);
        });
      } else {
        await source.transaction(removeSessionRows);
      }
      parentDeleted = true;
      this.logger.log(`Session deleted: ${session.name}`, {
        sessionId: id,
        action: 'delete',
      });

      // All credential directories were verified absent BEFORE the transaction freed the name.
    } finally {
      // Always clear the teardown mark so a later recreate/start with this id isn't suppressed. This
      // stop mark was set after fence #1, so clearing it on a rejected 409 only undoes what THIS
      // delete added — it does NOT touch reconnect timer / engine / last status / error / recovery
      // state (those are gated on parentDeleted below).
      this.stoppingSessions.delete(id);
      if (parentDeleted) {
        this.broadcaster.clear(id);
        // Drop the FAILED-reason entry too: it's keyed by a now-deleted UUID that can never be read
        // again, so leaving it would grow the map without bound across create/fail/delete churn.
        this.sessionErrors.clear(id);
        // Same unbounded-growth argument for the restriction entry, and the gauge it feeds must not
        // keep counting an account whose session no longer exists.
        this.sessionRestrictions.clear(id);
        // Presence is per-connection state that the deleted session can never receive again, and it
        // is keyed by an id that will never be read.
        this.presence.clear(id);
        // The stuck-auth recovery budget is keyed by id; a committed delete frees it (and a recreated
        // session under the same name gets a fresh UUID + fresh budget). Left only on a committed
        // delete so a failed/409 delete — the session still exists — keeps the budget intact.
        this.stuckAuthRecoveryUsed.delete(id);
      }
      // NOTE: pendingTeardowns is intentionally NOT cleared here. It is keyed by session NAME and
      // its entries self-remove on settlement (identity-checked). A delete that refused at either
      // fence MUST leave the entry in place — the name is still reserved against the live remover —
      // and a delete that succeeded already saw both fences pass, so no live remover exists.
    }
  }

  /**
   * The engine half of SessionService.onModuleDestroy: stop reconnect timers FIRST so nothing
   * reschedules mid-teardown (and so this always runs even if an engine.destroy() below hangs or
   * throws), then destroy engines in parallel, each isolated + time-bounded, so one stuck Chromium
   * can neither stall the shutdown nor abort teardown of the other sessions.
   */
  async shutdown(): Promise<void> {
    this.logger.event(LogLevel.INFO, 'session.command.shutdown_requested', 'shutdown', 'All sessions shutdown requested', { actorType: 'unknown' });
    for (const [, state] of this.reconnectStates) {
      if (state.timer) {
        clearTimeout(state.timer);
      }
    }
    this.reconnectStates.clear();

    const handles=[...this.engines];
    const tracked=handles.map(([,engine])=>this.host.isTrackedEngine?.(engine));
    const results=await Promise.allSettled(
      handles.map(async ([sessionId, engine]) => {
        if (this.host.isTrackedEngine?.(engine)) {
          this.stoppingSessions.add(sessionId);
          if(!await this.host.retireTracked!(sessionId,engine)) throw new Error("RETIREMENT_UNVERIFIED");
          return;
        }
        let completed = await this.fences.destroyEngineSafely(sessionId, engine);
        if (!completed) {
          // A CDP destroy may settle but leave its OS process alive, or the profile
          // process scan may fail. Match stop()'s escalation before abandoning this
          // session. Other sessions continue shutting down in parallel.
          this.logger.warn('Graceful engine shutdown incomplete; escalating to forced teardown', {
            sessionId, action: 'shutdown_browser_escalate',
          });
          completed = await this.fences.teardownEngineSafely(
            sessionId, engine, e => e.forceDestroy(), 'force-destroy',
          );
        }
        if (!completed) {
          this.logger.error('Engine shutdown incomplete; Brave ownership lock may remain', undefined, {
            sessionId, action: 'shutdown_browser_teardown_incomplete',
          });
        }
      }),
    );
    let failed=false;
    results.forEach((result,index)=>{
      if(result.status==='rejected'){
        if(tracked[index]) failed=true;
        this.logger.event(LogLevel.ERROR,'session.shutdown.unverified','shutdown',
          'Session retirement could not be verified',{sessionId:handles[index][0],reasonCode:'RUNTIME_ATTEMPT_UNVERIFIED'});
      }
    });
    // Never evict unresolved tracked handles, including on shutdown failure.
    for (const [id,engine] of this.engines) {
      if (!this.host.isTrackedEngine?.(engine)) this.engines.deleteIfLive(id,engine);
    }
    if(failed) throw new Error("SESSION_DRAIN_INCOMPLETE");
  }

  /**
   * Stop the engines for the given session ids WITHOUT touching the sessions DB row (the caller,
   * the infra import path, is about to DELETE that row as part of a full replace). This is the one
   * stop path that bypasses the session-row-keyed controls — every other path keys through the row,
   * so an engine orphaned by a restore was previously unstoppable until process restart.
   *
   * Each id is handled in isolation and time-bounded: a stuck Chromium/socket on one orphan can
   * neither stall nor abort the others, and the whole call is bounded by teardownEngineSafely's
   * per-engine 10s deadline. The mark + reconnect-cancel happen first so an in-flight reconnect
   * cannot resurrect the id while teardown runs. Engines that are mid-initialization (no entry in
   * `engines` yet) are marked but cannot be torn down here — their start() will see the stop mark
   * via its existing guard and self-abort; the caller learns about them in `notRunning`.
   *
   * Always resolves. Best-effort: a `failed` entry means teardown threw or timed out, and the engine
   * is removed from the Map regardless so it stops holding a concurrency slot.
   */
  async stopOrphanEngines(
    sessionIds: string[],
  ): Promise<{ stopped: string[]; notRunning: string[]; failed: string[] }> {
    this.logger.event(LogLevel.DEBUG, 'session.orphans.cleanup_requested', 'stopOrphanEngines', 'Orphan engine cleanup requested', { actorType: 'unknown' });
    const stopped: string[] = [];
    const notRunning: string[] = [];
    const failed: string[] = [];

    if (sessionIds.length === 0) return { stopped, notRunning, failed };

    await Promise.allSettled(
      sessionIds.map(async id => {
        // Mark + cancel BEFORE teardown so a late reconnect cannot resurrect the id mid-teardown.
        this.stoppingSessions.add(id);
        this.host.cancelReconnect(id);

        const engine = this.engines.getRetained(id);
        if (!engine) {
          // Either never started, or still inside initializeEngine (no Map entry yet). The stop mark
          // above is what aborts the initializing case via start()'s existing guard.
          notRunning.push(id);
          return;
        }
        if (this.host.isTrackedEngine?.(engine)) {
          try { await this.host.retireTracked!(id,engine); stopped.push(id); }
          catch { failed.push(id); }
          return;
        }
        try {
          const tornDown = await this.fences.destroyEngineSafely(id, engine);
          // The engine leaves the Map regardless of teardown outcome so it stops holding a
          // concurrency slot — but only a completed teardown counts as `stopped`. A throw/timeout
          // means the Chromium/socket may still be alive and writing, so the id lands in `failed`
          // and the caller (the infra import) can flag restartRequired instead of reporting a
          // clean stop for a wedged engine.
          this.engines.deleteIfLive(id, engine);
          if (tornDown) {
            stopped.push(id);
          } else {
            failed.push(id);
          }
        } catch (err) {
          // destroyEngineSafely never throws today (it isolates via teardownEngineSafely), but defend
          // against a future change so a single orphan cannot abort the batch.
          this.logger.error(`Failed to stop orphan engine for session ${id}`, String(err), {
            sessionId: id,
            action: 'stop_orphan_failed',
          });
          this.engines.deleteIfLive(id, engine);
          failed.push(id);
        }
      }),
    );

    return { stopped, notRunning, failed };
  }
}
