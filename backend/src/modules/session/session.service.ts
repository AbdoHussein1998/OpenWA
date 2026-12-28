import { probeSession } from './session-liveness-probe';
import {recordRecovery} from '../../common/metrics/session-reconnect-metrics';
import type { ProxyRestartAdmission } from '../proxy/proxy-restart-admission';
import type { RecoveryCommand } from './session-crash-recovery';
import type { SessionStartOrigin } from './session-start-origin';
import { lifecycleEvent, observeLifecycle, reportedProxyFailure } from '../../common/services/logging/log-lifecycle';
import { runWithLogOperation } from '../../common/services/logging/log-context';






import {
  HttpException,
  Injectable,
  NotFoundException,
  ConflictException,
  ServiceUnavailableException,
  BadRequestException,
  OnModuleDestroy,
  OnModuleInit,
  OnApplicationBootstrap,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  InjectRepository,
  InjectDataSource,
} from '@nestjs/typeorm';
import {
  Repository,
  In,
  Not,
  IsNull,
  DataSource,
  SelectQueryBuilder,
} from 'typeorm';
import {
  SessionScope,
  SessionScopeType,
} from '../access-control/session-scope';
import { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { setTimeout } from 'node:timers/promises';

import { EngineTransportError } from '../../common/errors/engine-transport.error';

import {
  Session,
  SessionStatus,
} from './entities/session.entity';

import {
  CreateSessionDto,
  SessionConfigResponseDto,
  UpdateSessionConfigDto,
} from './dto';

import {
  Agent,
} from '../teamleader/entities/agent.entity';

import { EngineRegistry } from '../../engine/engine-registry.service';
import { SessionLivenessWatchdog } from './session-liveness-watchdog.service';
import { SessionErrorStore } from './session-error-store.service';
import { SessionRestrictionStore } from './session-restriction-store.service';
import {
  PresenceStore,
  type ChatPresence,
} from './presence-store.service';
import {
  SessionEngineLifecycle,
  resolveReconnectConfig,
} from './session-engine-lifecycle.service';
import { SessionOwnershipService } from './session-ownership.service';
import { BrowserSwitchGate } from '../../engine/browser/browser-switch-gate';
import { browserSwitchRestoreIds } from '../../engine/browser/compatibility/browser-switch-restore';

import {
  paginate,
  ListOptions,
  resolveListWindow,
} from '../../common/utils/paginate';

import { isUniqueViolation } from '../../common/utils/db-errors';
import { resolveFeatureFlags } from '../../config/feature-flags';
import { ProxyAssignmentService, assertCentralizedCreateInput } from '../proxy/proxy-assignment.service';
import { withProxyMutationTransaction } from '../proxy/proxy-allocation-lock';
import { SessionRuntimeAttempt } from '../proxy/entities/session-runtime-attempt.entity';
import { ProxyReconfigurationJob } from '../proxy/entities/proxy-reconfiguration-job.entity';
import { hasUnfinishedProxyDeletion } from '../proxy/proxy-operation.service';
import { sessionCreatedHookPayload, sessionProxyProjection } from '../proxy/domain/session-proxy-projection';

import {
  IWhatsAppEngine,
  EngineStatus,
  ChatSummary,
  ChatState,
} from '../../engine/interfaces/whatsapp-engine.interface';

import { LogLevel,  createLogger } from '../../common/services/logger.service';
import { HookManager } from '../../core/hooks';

// Type-only: the module binds this class to PLUGIN_SESSION_PORT with a `useExisting` alias, which
// TypeScript does not check, so `implements` is what keeps the two in step.
import type {
  PluginSessionPort,
} from '../../core/plugins/plugin-host-ports';

/**
 * Stagger before the single transient-launch retry; short -
 * the claim is held while it waits.
 */
const SESSION_START_RETRY_DELAY_MS =
  2_000;

/**
 * Driver codes meaning "locked, try again", not "your query is wrong".
 *
 * These are unreachable through the message regex below, which is why the code is read separately.
 * better-sqlite3 reports lock contention as `code: 'SQLITE_BUSY'` with the message `database is
 * locked`, and TypeORM's QueryFailedError copies the driver's own properties onto itself while
 * rewriting the message to `SqliteError: database is locked`. So the code survives the wrap and the
 * token never appears in any message: matching `SQLITE_BUSY` as text could not fire on either shape.
 */
const TRANSIENT_DB_CODES =
  new Set([
    'SQLITE_BUSY',
    'SQLITE_LOCKED',
  ]);

/**
 * A launch failure worth one retry: infrastructure said "not now" (a 5xx, a transport death, a
 * database error while persisting status), not the session or the caller being refused. HTTP 4xx
 * and the documented 409 not-ready are deliberate answers, and a lost-claim ConflictException is a
 * real conflict.
 */
function isTransientLaunchFailure(
  error: unknown,
): boolean {
  // EngineTransportError (503) is the one mapped HTTP shape that means infrastructure died
  // mid-launch (dead page/socket at initialize). Every OTHER HttpException is a deliberate
  // answer: the 409 not-ready family reflects session state, the 504 auth-timeout family
  // reflects the account/proxy, and a 4xx is a refusal. The explicit early-exit (not a message
  // regex relying on the 504 texts never containing 'connection') pins that intent.
  if (
    error instanceof
    EngineTransportError
  ) {
    return true;
  }

  if (
    error instanceof
    HttpException
  ) {
    return false;
  }

  // TypeORM QueryFailedError and driver errors carry no HttpException shape.
  if (!(error instanceof Error)) {
    return false;
  }

  const code: unknown =
    (
      error as {
        code?: unknown;
      }
    ).code;

  if (
    typeof code === 'string' &&
    TRANSIENT_DB_CODES.has(code)
  ) {
    return true;
  }

  return /connection|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|terminating connection/i.test(
    error.message,
  );
}

/**
 * Pause between sequential auto-start launches so a burst of Chromium boots does not spike the host.
 */
export const AUTOSTART_THROTTLE_MS =
  2_000;

export interface CreateSessionOptions {
  /**
   * Tenant owner supplied from authenticated server context.
   *
   * null means a legacy/non-Team-Leader-owned session.
   */
  ownerTeamLeaderId?: string | null;
}

/**
 * The session-record API: CRUD over the sessions table, aggregate stats, and the thin engine query
 * proxies (QR/pairing/chats/groups/chat-state) behind the controller routes. Every engine LIFECYCLE
 * verb (start/stop/logout/forceKill/delete/stopOrphanEngines), the reconnect machinery, the engine
 * event wiring, and the status broadcast live in SessionEngineLifecycle — the sole writer of the
 * shared EngineRegistry. This service delegates those verbs one-directionally (no forwardRef), so
 * its public surface toward the controller and the feature modules is unchanged by the split.
 */
@Injectable()
export class SessionService
  implements
    OnModuleDestroy,
    OnModuleInit,
    OnApplicationBootstrap,
    PluginSessionPort
{
  private readonly proxyLifecycleCommands = new Set<string>();
  private readonly pendingStartAdmissions = new Map<string, number>();
  private readonly logger =
    createLogger(
      'SessionService',
    );

  // Live engine instances, owned by the shared EngineRegistry (the narrow port feature modules
  // inject instead of this whole service). SessionEngineLifecycle is the only writer; the query
  // proxies below read through this alias.
  private get engines(): EngineRegistry {
    return this.engineRegistry;
  }

  /**
   * The detached auto-start run; see onApplicationBootstrap.
   * Awaited by onModuleDestroy.
   */
  private autoStartRun:
    Promise<void> =
      Promise.resolve();

  /**
   * Set at the top of onModuleDestroy so the detached run stops
   * launching further sessions.
   */
  private shuttingDown =
    false;

  constructor(
    @InjectRepository(
      Session,
      'data',
    )
    private readonly sessionRepository:
      Repository<Session>,

    /**
     * Agent identities live in the `main` database.
     *
     * There intentionally cannot be a database FK from Agent to
     * Session because Session lives in the separate `data` database.
     *
     * This repository is therefore used to clear stale
     * assignedSessionId references after successful Session deletion.
     */
    @InjectRepository(
      Agent,
      'main',
    )
    private readonly agentRepository:
      Repository<Agent>,

    @InjectDataSource('data')
    private readonly dataSource:
      DataSource,

    private readonly engineRegistry:
      EngineRegistry,

    private readonly watchdog:
      SessionLivenessWatchdog,

    private readonly sessionErrors:
      SessionErrorStore,

    private readonly sessionRestrictions:
      SessionRestrictionStore,

    private readonly presence:
      PresenceStore,

    private readonly hookManager:
      HookManager,

    private readonly engineLifecycle:
      SessionEngineLifecycle,

    @Optional()
    private readonly configService?:
      ConfigService,

    // Trailing @Optional, like configService: the running app always provides it, while the
    // direct-construction unit tests omit it — every use below is `?.`-guarded, so a session simply
    // behaves as unowned there, which is what a single-process deployment is anyway.
    @Optional()
    private readonly ownership?:
      SessionOwnershipService,
    @Optional()
    private readonly browserSwitchGate?: BrowserSwitchGate,
    @Optional()
    private readonly proxyAssignment?: ProxyAssignmentService,
  ) {}

  /**
   * On startup, mark as disconnected the sessions whose engines this process was running, since no
   * engine survives a restart.
   *
   * Scoped to what this process may claim. An active status means "an engine is running somewhere",
   * and resetting all of them assumed that somewhere was always here — true of a single process,
   * and wrong beside a live peer, whose sessions would be reported disconnected while they are
   * serving traffic. A row held by another node with an unexpired lease is therefore left alone.
   */
  async onModuleInit():
    Promise<void> {
    // Never reset an unresolved tracked runtime from a boot scan.
    if (this.ownership?.strictMode) {
      await this.ownership.recoverCrashPage?.();
      return;
    }
    const activeStatuses = [
      SessionStatus.READY,
      SessionStatus.INITIALIZING,
      SessionStatus.QR_READY,
      SessionStatus.AUTHENTICATING,
      SessionStatus.ACTION_REQUIRED,
    ];

    const claimable =
      this.ownership
        ?.claimableWhere() ??
      [{}];

    const result =
      await this.sessionRepository.update(
        claimable.map(
          clause => ({
            ...clause,

            status:
              In(
                activeStatuses,
              ),
          }),
        ),

        {
          status:
            SessionStatus.DISCONNECTED,
        },
      );

    if (
      result.affected &&
      result.affected > 0
    ) {
      this.logger.log(
        `Reset ${result.affected} session(s) to disconnected on startup`,
        {
          action:
            'startup_reset',

          affected:
            result.affected,

          nodeId:
            this.ownership
              ?.nodeId,
        },
      );
    }
  }

  onApplicationBootstrap():
    void {
    // Start the liveness watchdog FIRST: it must run even when auto-start is disabled (sessions can
    // be started via the API at any time), so it can't sit behind the auto-start early-return below.
    // The watchdog owns the probe cadence and failure counting; a session it proves dead comes
    // back through the same disconnect path an engine-reported drop uses.
    this.watchdog.start(
      (
        id,
        engine,
        reason,
      ) =>
        this.engineLifecycle
          .handleEngineDisconnected(
            id,
            engine,
            reason,
          ),
    );

    // A session this node has lost belongs to a peer now, which is free to start its own engine.
    // Leaving ours running would put two engines on one WhatsApp account — the thing the claim
    // exists to prevent — so the engine goes down. stopOrphanEngines is the right verb: it tears
    // down locally and leaves the row alone, because the row is no longer ours to write.
    // The teardown report is not consulted here: losing a claim is not a request anyone is waiting
    // on, and stopOrphanEngines already logs what it could not stop.
    this.ownership
      ?.onLeaseLoss(
        async ids =>
          void (
            await this
              .engineLifecycle
              .stopOrphanEngines(
                ids,
              )
          ),
      );

    // Claims are only renewed while something still runs for them here, so a claim left behind by
    // an untracked teardown path lapses instead of pinning the session to this node forever.
    this.ownership
      ?.setEngineLiveness(
        id =>
          this.engineLifecycle
            .isEngineActive(
              id,
            ),
      );

    // Renewal runs regardless of auto-start: a session started through the API later is claimed the
    // same way and must keep its lease alive.
    if(this.ownership?.strictMode) this.ownership.onRecovered=id=>this.scheduleRestore(id);
    this.ownership
      ?.startHeartbeat();

    // DETACHED, deliberately. Nest binds the HTTP listener only after every onApplicationBootstrap
    // hook has settled, and this loop's duration is unbounded: one engine initialization is at least
    // 60s (resolveEngineInitTimeoutMs) and there is a 2s throttle between sessions, so a host with
    // ten authenticated sessions kept the port CLOSED — not unhealthy, closed — for ten minutes.
    // Every liveness probe in that window is a connection refusal, and no probe budget can cover a
    // bound that scales with the session count: the chart's is ~50s and the Dockerfile HEALTHCHECK
    // encodes the same expectation. Awaited on shutdown so a launch in flight is accounted for.
    this.autoStartRun =
      this.autoStartSessions()
        .catch(
          (
            error:
              unknown,
          ) => {
            // Previously this rejected out of the hook and aborted boot, so a transient database error
            // during the session scan took the whole gateway down rather than the auto-start.
            this.logger.error(
              'Auto-start scan failed',

              error instanceof
                Error
                ? error.message
                : String(
                    error,
                  ),

              {
                action:
                  'auto_start_scan_failed',
              },
            );
          },
        );
  }

  /**
   * Launch every previously authenticated session this node may claim, one at a time.
   *
   * Sequential with a throttle by design — these are Chromium launches — which is exactly why it
   * cannot run inside the bootstrap hook. See onApplicationBootstrap.
   */
  private readonly recovered = new Set<string>();
  private readonly queuedAt = new Map<string, number>();
  private restoreRun?:Promise<void>;

  scheduleRestore(id:string):void{
    if(this.shuttingDown) return;
    if(this.queuedAt.has(id)) { recordRecovery('restore_duplicate'); return; }
    this.queuedAt.set(id,Date.now());
    this.recovered.add(id);
    if(this.restoreRun) return;
    const next=async()=>{
      await this.autoStartRun;
      while(this.recovered.size && !this.shuttingDown){
        const batch=[...this.recovered].slice(0,64);
        for(const key of batch) this.recovered.delete(key);
        try{await this.autoStartSessions(batch);}
        catch{this.logger.warn('Recovered session restore scan failed',{reasonCode:'RESTORE_SCAN_FAILED'});}
        finally { for(const key of batch) this.queuedAt.delete(key); }
      }
    };
    this.restoreRun=next().finally(()=>{
      this.restoreRun=undefined;
      const first=this.recovered.values().next().value;
      if(first&&!this.shuttingDown){this.recovered.delete(first);this.queuedAt.delete(first);this.scheduleRestore(first);}
    });
  }

  private async autoStartSessions(only?:string[]):
    Promise<void> {
    this.logger.event(LogLevel.DEBUG, 'session.auto_start_sessions.started', 'autoStartSessions', 'Session auto-restore sweep started', {});
    // An explicit unified activation has captured exact restart intent. Restore
    // it even when ordinary startup is disabled, including pre-QR sessions.
    // Resolve inside the detached sweep so corrupt journals cannot abort API boot.
    const automaticRestoreIds = browserSwitchRestoreIds(undefined, true);
    if (automaticRestoreIds !== null && this.configService?.get<string>('engine.type') !== 'whatsapp-web.js') return;
    if (automaticRestoreIds === null && !resolveFeatureFlags(this.configService).autoStartSessions) return;
    const restoreIds = automaticRestoreIds ?? browserSwitchRestoreIds();
    if (restoreIds !== null && restoreIds.size === 0) return;
    // Restricted to sessions this node may claim. Without it every replica scans the same rows and
    // races to launch the same engines, which is a WhatsApp account being opened twice, not merely
    // duplicated work.
    const claimable =
      this.ownership
        ?.claimableWhere() ??
      [{}];

    const candidates =
      await this.sessionRepository.find(
        {
          where:
            claimable.map(
              clause => ({
                ...clause,

                ...(only ? {id:In(only),phone:Not(IsNull()),status:SessionStatus.DISCONNECTED} : automaticRestoreIds !== null
                  ? { id: In([...automaticRestoreIds]) }
                  : { phone: Not(IsNull()), status: SessionStatus.DISCONNECTED }),
              }),
            ),
        },
      );

    const sessions = candidates.filter(session => session.lifecycleIntent !== 'STOP' && (restoreIds === null || restoreIds.has(session.id)));

    if (
      sessions.length === 0
    ) {
      return;
    }

    this.logger.log(
      `Auto-starting ${sessions.length} ${automaticRestoreIds !== null ? 'captured' : 'previously authenticated'} session(s)`,
      {
        action:
          'auto_start',

        count:
          sessions.length,
      },
    );

    for (
      let i = 0;
      i < sessions.length;
      i++
    ) {
      // A shutdown landing mid-run must not launch anything further: onModuleDestroy tears down what
      // exists, and a browser launched after that point is never destroyed.
      if (this.browserSwitchGate?.draining) return;
      if (
        this.shuttingDown
      ) {
        this.logger.log(
          `Auto-start stopped at ${i} of ${sessions.length} session(s): shutting down`,
          {
            action:
              'auto_start_aborted',
          },
        );

        return;
      }

      const session =
        sessions[i];

      try {
        const queued=this.queuedAt.get(session.id);
        await this.start(
          session.id, only ? "ADOPTION" : automaticRestoreIds !== null ? 'ACTIVATION_RESTORE' : 'BOOT',
        );
        if(only && queued!==undefined)recordRecovery('restore_started',Date.now()-queued);

        this.logger.log(
          `Auto-started session: ${session.name}`,
          {
            sessionId:
              session.id,

            action:
              'auto_start_success',
          },
        );
      } catch (
        error:
          unknown
      ) {
        const errorMessage =
          error instanceof
          Error
            ? error.message
            : 'Unknown error';

        this.logger.error(
          `Auto-start failed for session: ${session.name}`,
          errorMessage,
          {
            sessionId:
              session.id,

            action:
              'auto_start_failed',
          },
        );
      }

      // Throttle between sequential Chromium launches; no need to wait after the last one.
      if (
        i <
        sessions.length - 1
      ) {
        await setTimeout(
          AUTOSTART_THROTTLE_MS,
        );
      }
    }
  }

  private draining?:Promise<void>;

  async onModuleDestroy():Promise<void>{
    // The explicit pre-close caller reports the failure. Let Nest close the DB too.
    if(this.draining) return this.draining.catch(()=>undefined);
    return this.drainForShutdown();
  }

  drainForShutdown():Promise<void>{
    const started = Date.now();
    return this.draining ??= this.drainEngines().then(
      () => recordRecovery('drain_completed', Date.now()-started),
      error => { recordRecovery('drain_failed', Date.now()-started); throw error; },
    );
  }

  private async drainEngines():Promise<void>{
    this.shuttingDown=true;
    this.watchdog.stop();
    this.ownership?.beginDrain?.();
    try {
      await this.autoStartRun;
      await this.restoreRun;
      await Promise.allSettled([...this.restartRuns]);
      try {
        await this.engineLifecycle.shutdown();
      } finally {
        // The strict release predicate excludes every unresolved attempt.
        await this.ownership?.releaseAll();
      }
    } finally {
      this.ownership?.stopHeartbeat();
    }
  }

  async create(
    dto: CreateSessionDto,
    options:
      CreateSessionOptions = {},
  ): Promise<Session> {
    this.logger.event(LogLevel.DEBUG, 'session.create.started', 'create', 'Resource create started', {});
    const flags = resolveFeatureFlags(this.configService);
    if (flags.proxyAllocation) {
      assertCentralizedCreateInput(dto);
      if (!flags.proxyRegistry || !this.proxyAssignment) {
        throw new ServiceUnavailableException({ code: 'PROXY_ALLOCATION_UNAVAILABLE' });
      }
    }
    // Check if session with same name exists.
    const existing =
      await this.sessionRepository
        .findOne({
          where: {
            name:
              dto.name,
          },
        });

    if (existing) {
      throw new ConflictException(
        `Session with name '${dto.name}' already exists`,
      );
    }

    const session =
      this.sessionRepository.create(
        {
          name:
            dto.name,

          /**
           * Tenant ownership comes only from authenticated
           * server context, never from CreateSessionDto.
           */
          ownerTeamLeaderId:
            options
              .ownerTeamLeaderId ??
            null,

          /**
           * Optional display/intention metadata.
           * Never use targetPhone for authorization.
           */
          targetPhone:
            dto.targetPhone ??
            null,

          config:
            dto.config ||
            {},

          proxyUrl:
            dto.proxyUrl ||
            null,

          proxyType:
            dto.proxyType ||
            null,

          everStarted: false,

          status:
            SessionStatus.CREATED,
        },
      );

    /**
     * The findOne pre-check above is only the common fast path.
     * Concurrent requests may still hit the unique constraint,
     * so preserve the existing 409 translation.
     */
    let saved:
      Session;

    try {
      // Existing transaction boundary: no nested transactions and no allocation from Start.
      saved = flags.proxyAllocation
        ? await this.proxyAssignment!.createNewSession(session)
        : flags.proxyRegistry || flags.proxyMutations
          ? await withProxyMutationTransaction(this.dataSource, manager => manager.save(session))
          : await this.dataSource.transaction(manager => manager.save(session));
    } catch (err) {
      if (
        isUniqueViolation(
          err,
        )
      ) {
        throw new ConflictException(
          `Session with name '${dto.name}' already exists`,
        );
      }

      throw err;
    }

    this.logger.log(
      `Session created: ${saved.name}`,
      {
        sessionId:
          saved.id,

        action:
          'create',
      },
    );

    lifecycleEvent(this.logger, LogLevel.INFO, 'session.created', 'create', 'Session row committed', {
      sessionId: saved.id, status: 'succeeded', nextStatus: saved.status, proxyEnabled: sessionProxyProjection(saved).assigned,
    });

    // Hooks run outside the DB transaction because they perform I/O.
    await this.hookManager
      .execute(
        'session:created',
        sessionCreatedHookPayload(saved),
        {
          sessionId:
            saved.id,

          source:
            'SessionService',
        },
      );

    return saved;
  }

  async findAll(
    scope:
      SessionScope,
    opts:
      ListOptions = {},
  ): Promise<Session[]> {
    const {
      limit,
      offset,
    } =
      resolveListWindow(
        opts.limit,
        opts.offset,
      );

    const query =
      this.sessionRepository
        .createQueryBuilder(
          'session',
        )
        .orderBy(
          'session.createdAt',
          'DESC',
        )
        .take(limit)
        .skip(offset);

    this.applySessionScope(
      query,
      scope,
    );

    const sessions =
      await query.getMany();

    return sessions.map(
      session =>
        this.attachRuntimeState(
          session,
        ),
    );
  }

  /**
   * Apply an effective tenant session scope to a SQL query.
   *
   * IMPORTANT:
   *
   * OWNER_AND_IDS means:
   *
   *   ownerTeamLeaderId = :owner
   *   AND
   *   id IN (...)
   *
   * Never convert it to TypeORM:
   *
   *   where: [
   *     { ownerTeamLeaderId: ... },
   *     { id: In(...) },
   *   ]
   *
   * because an array of where objects is OR.
   */
  private applySessionScope(
    query:
      SelectQueryBuilder<Session>,
    scope:
      SessionScope,
  ): void {
    switch (
      scope.type
    ) {
      case SessionScopeType.ALL:
        return;

      case SessionScopeType.NONE:
        /**
         * Always false, without relying on an empty IN().
         */
        query.andWhere(
          '1 = 0',
        );
        return;

      case SessionScopeType.IDS:
        query.andWhere(
          'session.id IN (:...scopeSessionIds)',
          {
            scopeSessionIds:
              [
                ...scope.sessionIds,
              ],
          },
        );
        return;

      case SessionScopeType.OWNER:
        query.andWhere(
          'session.ownerTeamLeaderId = :scopeOwnerTeamLeaderId',
          {
            scopeOwnerTeamLeaderId:
              scope.ownerTeamLeaderId,
          },
        );
        return;

      case SessionScopeType.OWNER_AND_IDS:
        query
          .andWhere(
            'session.ownerTeamLeaderId = :scopeOwnerTeamLeaderId',
            {
              scopeOwnerTeamLeaderId:
                scope.ownerTeamLeaderId,
            },
          )
          .andWhere(
            'session.id IN (:...scopeSessionIds)',
            {
              scopeSessionIds:
                [
                  ...scope.sessionIds,
                ],
            },
          );
        return;

      default: {
        const exhaustiveCheck:
          never =
            scope;

        throw new Error(
          `Unsupported session scope: ${JSON.stringify(
            exhaustiveCheck,
          )}`,
        );
      }
    }
  }

  async findOne(
    id:
      string,
  ): Promise<Session> {
    const session =
      await this.sessionRepository
        .findOne({
          where: {
            id,
          },
        });

    if (!session) {
      throw new NotFoundException(
        `Session with id '${id}' not found`,
      );
    }

    return this.attachRuntimeState(
      session,
    );
  }

  /**
   * Attach the transient fields no column carries: why the session last failed, and whether
   * WhatsApp is restricting its account. See SessionErrorStore / SessionRestrictionStore — each map
   * and its projection live together.
   */
  private attachRuntimeState(
    session:
      Session,
  ): Session {
    return this.sessionRestrictions
      .attachTo(
        this.sessionErrors
          .attachTo(
            session,
          ),
      );
  }

  /**
   * Project the opaque `config` column onto the three keys the engine actually reads, resolved
   * through the same clamp the engine uses — so a legacy row holding an out-of-range value reports
   * what will really happen rather than what someone once wrote.
   */
  private projectConfig(
    config:
      Record<
        string,
        unknown
      >,
  ):
    SessionConfigResponseDto {
    const {
      maxAttempts,
      baseDelay,
    } =
      resolveReconnectConfig(
        config,
      );

    return {
      // Strict `=== true` mirrors maybeAutoRejectCall: a truthy string or 1 left in the opaque blob
      // must not read as opted in here when it would not opt in there.
      autoRejectCalls:
        config
          ?.autoRejectCalls ===
        true,

      maxReconnectAttempts:
        Number.isFinite(
          maxAttempts,
        )
          ? maxAttempts
          : null,

      reconnectBaseDelay:
        baseDelay,
    };
  }

  async getConfig(
    id:
      string,
  ):
    Promise<SessionConfigResponseDto> {
    const session =
      await this.findOne(
        id,
      );

    return this.projectConfig(
      session.config ??
        {},
    );
  }

  /**
   * Merge the supplied keys into `config` and persist. Merge rather than replace: the column is
   * documented as an opaque blob, so a key this endpoint does not know about belongs to the
   * operator and must survive a write that never mentioned it.
   *
   * An explicit `null` deletes the key, which is the only way back to a default that no in-range
   * value can express (`maxReconnectAttempts` unlimited). `undefined` — the key simply absent from
   * the request — leaves the stored value alone.
   *
   * No restart, and deliberately no engine call: `autoRejectCalls` is re-read from this row on
   * every incoming call, so the write alone is what takes effect. The reconnect pair is read once
   * per start() into reconnectStates, so it lands on the next start; that asymmetry is documented
   * on the DTO rather than papered over by forcing a reconnect nobody asked for.
   */
  async updateConfig(
    id:
      string,
    dto:
      UpdateSessionConfigDto,
  ):
    Promise<SessionConfigResponseDto> {
    const session =
      await this.findOne(
        id,
      );

    const config = {
      ...(
        session.config ??
        {}
      ),
    };

    for (
      const key of [
        'autoRejectCalls',
        'maxReconnectAttempts',
        'reconnectBaseDelay',
      ] as const
    ) {
      const value =
        dto[key];

      if (
        value ===
        undefined
      ) {
        continue;
      }

      if (
        value ===
        null
      ) {
        delete config[key];
      } else {
        config[key] =
          value;
      }
    }

    // update() with an explicit object rather than save() on the loaded entity: the entity carries
    // runtime-attached fields (lastError, restriction) that no column backs, and save() would try to
    // write the whole row back from a snapshot taken before this await.
    await this.sessionRepository
      .update(
        id,
        {
          config:
            config as QueryDeepPartialEntity<
              Record<
                string,
                unknown
              >
            >,
        },
      );

    return this.projectConfig(
      config,
    );
  }

  /**
   * Record removal + engine retirement + credential purge.
   *
   * Session deletion itself is owned by SessionEngineLifecycle.
   *
   * After that data-DB deletion succeeds, stale Agent assignments are
   * cleared from the separate main database.
   */
  delete(id: string): Promise<void> {
    return runWithLogOperation({ sessionId: id }, () => observeLifecycle(this.logger, 'session.command.delete', 'delete',
      () => this.runProxyLifecycleCommand(id, () => this.deleteScoped(id)), { sessionId: id }));
  }

  private async assertNoProxyRetirement(id: string): Promise<void> {
    if(!this.proxyAssignment) return;
    const count=await this.dataSource.getRepository(ProxyReconfigurationJob).countBy([
      {sessionId:id,retirementRequired:true,retirementVerifiedAt:IsNull()},
      {sessionId:id,action:'STOP_ONLY',retirementVerifiedAt:IsNull()},
    ]);
    if(count || await hasUnfinishedProxyDeletion(this.dataSource.manager,id)) throw new ConflictException({code:'PROXY_RETIREMENT_PENDING'});
  }

  private runProxyLifecycleCommand<T>(id: string, command: () => Promise<T>): Promise<T> {
    if (!this.proxyAssignment && !this.ownership?.strictMode) return command();
    if (this.proxyLifecycleCommands.has(id)) return Promise.reject(new ConflictException({code:'LIFECYCLE_BUSY'}));
    this.proxyLifecycleCommands.add(id);
    return command().finally(() => {
      this.proxyLifecycleCommands.delete(id);
    });
  }

  private async deleteScoped(id: string): Promise<void> {
    this.logger.event(LogLevel.DEBUG, 'session.delete.started', 'delete', 'Session delete service requested', {});
    const strict = this.ownership?.strictMode === true;
    const flags = resolveFeatureFlags(this.configService);
    if ((this.engineLifecycle.hasRuntimeAttemptLedger() || flags.proxyRegistry || flags.proxyAllocation || flags.proxyMutations) &&
        (this.pendingStartAdmissions.has(id) || this.engineLifecycle.isProxyLifecycleBusy(id)))
      throw new ConflictException({code:'LIFECYCLE_BUSY'});
    // Hold local admission through credential purge without holding a database transaction.
    const release = !strict && (this.engineLifecycle.hasRuntimeAttemptLedger() || flags.proxyRegistry || flags.proxyAllocation || flags.proxyMutations)
      ? this.browserSwitchGate?.reserveMaintenance() : undefined;
    // Set the tearing-down mark SYNCHRONOUSLY, before the ownership fence's awaited query. The
    // pre-initialize retirement race needs this mark visible to an in-flight start()'s
    // post-INITIALIZING check by the time that write settles; awaiting anything first — the fence's
    // COUNT, or delete()'s own requireSession — would let the mark land after that window. A mark
    // left behind when the fence refuses (409) is harmless and is cleared by the next start().
    this.engineLifecycle
      .markStopping(
        id,
      );

    try {
      if(this.proxyAssignment) await this.assertNoProxyRetirement(id);
      if (strict) {
        // Retire only a locally owned engine through the tracked STOP path. The durable
        // deletion transaction revalidates ownerlessness and complete history afterward.
        if (this.ownership!.owns(id)) await this.stopScoped(id,'USER_STOP');
      } else if (this.ownership) {
        await this.assertNotHeldElsewhere(id);
      }

      /**
       * This performs the actual Session lifecycle deletion.
       *
       * Agent cleanup must NOT happen before this resolves.
       */
      await this.engineLifecycle
        .delete(
          id,
        );

      /**
       * Preserve the existing ownership release semantics.
       */
      await this.ownership
        ?.release(
          id,
        );

      /**
       * Session lives in `data`, while Agent lives in `main`.
       *
       * Cross-database FK / ON DELETE SET NULL cannot be used, so
       * clear stale assignments explicitly after successful deletion.
       */
      await this
        .clearAgentAssignmentsForDeletedSession(
          id,
        );
    } catch (error) {
      this.discardStopMarkForMissingSession(
        id,
        error,
      );

      throw error;
    } finally {
      release?.();
    }
  }

  /**
   * Clear every Agent assignment referencing a Session that has just
   * been successfully deleted.
   *
   * This is intentionally a single set-based UPDATE rather than
   * loading and saving Agents individually.
   *
   * Security remains fail-closed even if this main-DB operation fails:
   * SessionTenantAccessService still requires the referenced Session
   * row to exist. However, surfacing the cleanup error prevents the
   * deletion workflow from falsely reporting complete success while
   * stale identity state remains.
   */
  private async clearAgentAssignmentsForDeletedSession(
    sessionId:
      string,
  ): Promise<void> {
    try {
      const result =
        await this.agentRepository
          .update(
            {
              assignedSessionId:
                sessionId,
            },
            {
              assignedSessionId:
                null,
            },
          );

      if (
        result.affected &&
        result.affected > 0
      ) {
        this.logger.log(
          `Cleared ${result.affected} Agent assignment(s) for deleted session ${sessionId}`,
          {
            sessionId,

            affected:
              result.affected,

            action:
              'session_agent_assignments_cleared',
          },
        );
      }
    } catch (error) {
      this.logger.error(
        `Failed to clear Agent assignments for deleted session ${sessionId}`,

        error instanceof
          Error
          ? error.message
          : String(
              error,
            ),

        {
          sessionId,

          action:
            'session_agent_assignment_cleanup_failed',
        },
      );

      throw error;
    }
  }

  /**
   * Reclaim the entry-time stop mark when the id turns out to have no session row.
   *
   * The mark is set synchronously, before the awaited existence check — deliberately, and the
   * comments above say why. A mark left behind by a refusal is harmless because the next start()
   * clears it, but that presupposes a row: start() and delete() both clear the mark only after
   * their own requireSession, so for an id that never had one the entry is unreachable by every
   * reclamation path and survives for the life of the process. A 404 also means there is no engine
   * and no in-flight start() for the mark to guard, so dropping it is safe as well as necessary.
   */
  private discardStopMarkForMissingSession(
    id:
      string,
    error:
      unknown,
  ): void {
    if (
      error instanceof
      NotFoundException
    ) {
      this.engineLifecycle
        .clearStopping(
          id,
        );
    }
  }

  /**
   * Refuse a lifecycle write for a session a LIVE peer is running.
   *
   * start() is fenced by the claim itself, and logout/force-kill require a local engine, so they
   * cannot act on a peer's session. stop() and delete() can: neither needs an engine here, so
   * without this a request landing on the wrong node — routine when ownership is configured but
   * request routing is not — writes DISCONNECTED over a peer's live session, or deletes its row and
   * credentials outright, while the peer's engine keeps running. A LAPSED claim is not fenced: the
   * holder may be gone, and taking over is exactly what the claim rule allows.
   */
  private async assertNotHeldElsewhere(
    id:
      string,
  ):
    Promise<void> {
    if (
      await this.ownership
        ?.isHeldByOtherNode(
          id,
        )
    ) {
      throw new ConflictException(
        `Session ${id} is running on another node`,
      );
    }
  }

  start(id: string, origin: SessionStartOrigin = 'INTERNAL'): Promise<Session> {
    return runWithLogOperation({ sessionId: id }, () => observeLifecycle(this.logger, 'session.command.start', 'start', () => this.startScoped(id, origin), { sessionId: id }));
  }

  private async startScoped(id: string, origin: SessionStartOrigin,
    reviewed?: { generation: number; proxyVersion: number; stopped: boolean }): Promise<Session> {
    if(origin==='ADOPTION' && this.ownership?.strictMode){
      const latest=await this.findOne(id);
      if(latest.lifecycleIntent==='STOP'||latest.status!==SessionStatus.DISCONNECTED||!latest.phone||latest.nodeId)
        throw new ConflictException({code:'RECOVERY_STATE_CHANGED'});
    }
    if(this.shuttingDown) throw new ServiceUnavailableException({code:'SESSION_DRAINING'});
    if ((this.engineLifecycle.hasRuntimeAttemptLedger() || this.ownership?.strictMode) && this.proxyLifecycleCommands.has(id)) throw new ConflictException({code:'LIFECYCLE_BUSY'});
    const releaseStart = this.browserSwitchGate?.reserveStart();
    this.pendingStartAdmissions.set(id, (this.pendingStartAdmissions.get(id) ?? 0) + 1);
    try {
    this.logger.event(LogLevel.DEBUG, 'session.start.started', 'start', 'Session start service requested', {});
    if(this.proxyAssignment) await this.assertNoProxyRetirement(id);
    // Claimed before the engine is launched, never after: launching first and discovering the
    // session belongs elsewhere would already have opened a second connection to the account.
    if (this.ownership) {
      const ownership=this.ownership;
      const decision = await (ownership.claimForStart
        ? ownership.claimForStart(id)
        : ownership.claim(id).then(claimed=>({claimed,recovery:undefined})))
        .catch(()=>{recordRecovery('ownership_unavailable'); throw new ServiceUnavailableException({code:'SESSION_OWNERSHIP_UNAVAILABLE',message:'Session ownership unavailable'});});
      if (!decision.claimed) {
        recordRecovery(decision.recovery==='RUNTIME_UNVERIFIED'?'runtime_unverified':
          decision.recovery==='JOB_FENCED'?'job_fenced':'owner_fenced');
        const row=await this.findOne(id);
        if (decision.recovery==='RUNTIME_UNVERIFIED') throw new ConflictException({
          code:'RUNTIME_ATTEMPT_UNVERIFIED',message:'Previous runtime closure could not be verified.',recoveryRequired:true,retryable:false,
        });
        if (decision.recovery==='JOB_FENCED') throw new ConflictException({code:'PROXY_RETIREMENT_PENDING',message:'Session retirement pending.'});
        const remote=row?.nodeId && row.nodeId!==ownership.nodeId && row.leaseExpiresAt && row.leaseExpiresAt>new Date();
        throw new ConflictException({
          code:remote?'SESSION_OWNED_ELSEWHERE':'SESSION_OWNERSHIP_UNVERIFIED',
          message:remote||!ownership.strictMode ? 'Session '+id+' is running on another node':'Session ownership could not be verified.',
        });
      }
    }

    try {
      if (reviewed) {
        await this.runProxyLifecycleCommand(id, async () => {
          const row = await this.sessionRepository.findOneBy({ id });
          if (!row || row.status !== SessionStatus.DISCONNECTED || !this.ownership?.owns(id) ||
              row.nodeId !== this.ownership.nodeId || row.lifecycleGeneration !== reviewed.generation ||
              row.proxyConfigVersion !== reviewed.proxyVersion ||
              row.lifecycleIntent !== (reviewed.stopped ? 'STOP' : 'RUN') ||
              this.engineLifecycle.isEngineActive(id) || this.pendingStartAdmissions.get(id) !== 1)
            throw new ConflictException({ code: 'RECOVERY_STATE_CHANGED' });
          if (reviewed.stopped) await this.engineLifecycle.prepareUserStart(id);
        });
        // Exactly one service admission. Never enqueue an automatic restore or retry a replacement.
        return await this.engineLifecycle.start(id, 'SAVED_RECONNECT');
      }
      if (origin === 'USER_START' && this.engineLifecycle.prepareUserStart) {
        await this.runProxyLifecycleCommand(id, () => this.engineLifecycle.prepareUserStart(id));
      }
      return await this
        .startWithTransientRetry(
          id, origin,
        );
    } catch (error) {
      // A failed or refused start must not leave the claim pinned here — the heartbeat would renew
      // it and the session could never be started anywhere else. Released only when nothing is
      // actually alive locally: an "already starting/started" refusal means this node genuinely
      // runs the engine, and releasing then would invite a peer to open a second connection.
      await this
        .releaseUnlessEngineActive(
          id,
        );

      throw error;
    }
    } finally {
      const remaining = this.pendingStartAdmissions.get(id)! - 1;
      if (remaining) this.pendingStartAdmissions.set(id, remaining);
      else this.pendingStartAdmissions.delete(id);
      releaseStart?.();
    }
  }

  /**
   * One bounded retry for a TRANSIENT launch failure (a database hiccup while persisting the
   * initial status, a transport blip while the adapter boots). A transient failure during adopt or
   * boot auto-start used to release the claim and end the story: nothing ever retried, so the
   * session stayed down until some process restarted. The retry keeps the claim held (the outer
   * catch only runs when this gives up), and re-claims it if the retry window outlived the lease -
   * a lapsed claim must not turn the retry into a 409.
   *
   * Bounded to one retry on a short stagger: a persistent failure is a real fault, and an
   * unbounded loop here would hold the concurrency slot hostage. HTTP-shaped refusals (409
   * not-ready, 4xx) are NOT transient - they propagate immediately.
   */
  private async startWithTransientRetry(
    id:
      string,
    origin: SessionStartOrigin,
  ):
    Promise<Session> {
    const pendingFence = this.engineLifecycle.captureStartFence?.(id);
    const originalFence = pendingFence ? await pendingFence : undefined;
    try {
      return await this
        .engineLifecycle
        .start(
          id, origin,
        );
    } catch (error) {
      // A second launch can obscure the proxy failure behind the retired attempt fence.
      const proxyFailure = reportedProxyFailure(error);
      if (proxyFailure) {
        throw new HttpException({
          code: proxyFailure,
          message: proxyFailure === 'ERR_TUNNEL_CONNECTION_FAILED'
            ? 'The proxy could not open an HTTPS tunnel to WhatsApp Web. Check its access rules or use another proxy.'
            : `WhatsApp Web could not connect through the proxy (${proxyFailure}). Check the proxy configuration.`,
        }, 502);
      }
      if (
        !isTransientLaunchFailure(
          error,
        )
      ) {
        throw error;
      }

      this.logger.warn(
        `Transient launch failure for session ${id}; retrying once`,
        {
          sessionId:
            id,

          action:
            'session_start_transient_retry',

          error:
            error instanceof
              Error
              ? error.message
              : String(
                  error,
                ),
        },
      );

      await setTimeout(
        SESSION_START_RETRY_DELAY_MS,
      );

      // The lease may have lapsed while the first attempt ran; the retry must keep holding the
      // claim, never 409 on the session it already owns.
      if (
        this.ownership &&
        !(
          await this.ownership
            .claim(
              id,
            )
        )
      ) {
        await this.findOne(
          id,
        );

        throw new ConflictException(
          `Session ${id} is running on another node`,
        );
      }

      if (originalFence) await this.engineLifecycle.assertStartFence(originalFence);
      return this
        .engineLifecycle
        .start(
          id, origin,
        );
    }
  }

  stop(id: string, origin: 'USER_STOP' | 'DRAIN' = 'USER_STOP'): Promise<Session> {
    return runWithLogOperation({ sessionId: id }, () => observeLifecycle(this.logger, 'session.command.stop', 'stop',
      () => this.runProxyLifecycleCommand(id, () => this.stopScoped(id, origin)), { sessionId: id }));
  }

  private async stopScoped(id: string, origin: 'USER_STOP' | 'DRAIN'): Promise<Session> {
    this.logger.event(LogLevel.DEBUG, 'session.stop.started', 'stop', 'Session stop service requested', {});
    // Synchronous stop-mark before the awaited fence — see delete() for why.
    this.engineLifecycle
      .markStopping(
        id,
      );

    let session:
      Session;

    try {
      if(this.proxyAssignment) await this.assertNoProxyRetirement(id);
      if (
        this.ownership
      ) {
        await this
          .assertNotHeldElsewhere(
            id,
          );
      }

      if (this.ownership?.strictMode && !this.ownership.owns(id) && !await this.ownership.claim(id))
        throw new ConflictException({code:'SESSION_OWNERSHIP_UNVERIFIED'});
      session = origin === 'DRAIN' ? await this.engineLifecycle.stop(id, origin) : await this.engineLifecycle.stop(id);
    } catch (error) {
      // Deliberately no release here, unlike logout()/forceKill(): this catch also carries the
      // foreign-node 409, where the claim is the peer's and a blanket release would delete it. The
      // local-502 path keeps the claim, and only claims with a live engine are renewed — it lapses
      // at lease TTL instead of pinning the session here.
      this.discardStopMarkForMissingSession(
        id,
        error,
      );

      throw error;
    }

    // Handed back on the way out so a peer can pick it up immediately rather than waiting for the
    // lease to lapse. Stop is the deliberate end of this process's ownership — but a start() that
    // began before this stop and is still mid-launch owns the claim now, so the same
    // engine-liveness guard the failure paths use applies here: releasing under an in-flight start
    // would leave a live engine on an unclaimed row that no heartbeat renews and any peer may
    // start a second time.
    await this
      .releaseUnlessEngineActive(
        id,
      );

    return session;
  }

  /** See SessionEngineLifecycle.logout() for the full unlink/502 contract. */
  logout(id: string): Promise<Session> {
    return runWithLogOperation({ sessionId: id }, () => observeLifecycle(this.logger, 'session.command.logout', 'logout',
      () => this.runProxyLifecycleCommand(id, () => this.logoutScoped(id)), { sessionId: id }));
  }

  private async logoutScoped(id: string): Promise<Session> {
    this.logger.event(LogLevel.DEBUG, 'session.logout.started', 'logout', 'Session logout service requested', {});
    if (this.engines.has(id)) this.engineLifecycle.markStopping(id);
    if(this.proxyAssignment) await this.assertNoProxyRetirement(id);
    try {
      const session =
        await this
          .engineLifecycle
          .logout(
            id,
          );

      // Torn down locally on the 200 path — hand the claim back the way stop() does.
      await this
        .releaseUnlessEngineActive(
          id,
        );

      return session;
    } catch (error) {
      this.discardStopMarkForMissingSession(id, error);
      // The 502-incomplete path tears the engine down too, and a "not started" refusal never had
      // one — either way a claim that no longer covers an engine must not survive the call.
      await this
        .releaseUnlessEngineActive(
          id,
        );

      throw error;
    }
  }

  forceKill(id: string): Promise<Session> {
    return runWithLogOperation({ sessionId: id }, () => observeLifecycle(this.logger, 'session.command.force_kill', 'forceKill',
      () => this.runProxyLifecycleCommand(id, () => this.forceKillScoped(id)), { sessionId: id }));
  }

  private async forceKillScoped(id: string): Promise<Session> {
    this.logger.event(LogLevel.DEBUG, 'session.force_kill.started', 'forceKill', 'Session forced teardown service requested', {});
    if (this.engines.has(id)) this.engineLifecycle.markStopping(id);
    if(this.proxyAssignment) await this.assertNoProxyRetirement(id);
    try {
      const session =
        await this
          .engineLifecycle
          .forceKill(
            id,
          );

      await this
        .releaseUnlessEngineActive(
          id,
        );

      return session;
    } catch (error) {
      this.discardStopMarkForMissingSession(id, error);
      await this
        .releaseUnlessEngineActive(
          id,
        );

      throw error;
    }
  }

  /**
   * Hand the claim back unless something still runs here
   * (engine, in-flight start, pending reconnect).
   */
  private async releaseUnlessEngineActive(
    id:
      string,
  ):
    Promise<void> {
    if (
      !this.ownership ||
      this.engineLifecycle
        .isEngineActive(
          id,
        )
    ) {
      return;
    }

    await this.ownership
      .release(
        id,
      );
  }

  async getQRCode(
    id:
      string,
  ): Promise<{
    qrCode: string;
    status: SessionStatus;
  }> {
    const session =
      await this.findOne(
        id,
      );

    const engine =
      this.engines.require(
        id,

        () =>
          new BadRequestException(
            'Session is not started. Call POST /sessions/:sessionId/start first.',
          ),
      );

    const qrCode =
      engine.getQRCode();

    if (!qrCode) {
      const engineStatus =
        engine.getStatus();

      // The browser/engine state changes before the asynchronous DB status write necessarily
      // settles. Once a scanned QR has been consumed, prefer that live state so this endpoint does
      // not keep telling the dashboard to wait for/scan a QR while the same engine is already
      // authenticating or ready.
      if (
        engineStatus ===
          EngineStatus.READY ||
        session.status ===
          SessionStatus.READY
      ) {
        throw new BadRequestException(
          'Session is already authenticated, no QR code needed',
        );
      }

      if (
        engineStatus ===
        EngineStatus.AUTHENTICATING
      ) {
        throw new BadRequestException(
          'Session is authenticating. The QR code has already been consumed; please wait for the session to become ready.',
        );
      }

      throw new BadRequestException(
        'QR code is not ready yet. Please wait...',
      );
    }

    return {
      qrCode,
      status:
        session.status,
    };
  }

  /**
   * Request an 8-char pairing code (link via phone number) as an alternative to scanning the QR.
   * The session must be started but not yet authenticated.
   */
  async requestPairingCode(
    id:
      string,
    phoneNumber:
      string,
  ): Promise<{
    pairingCode: string;
    status: SessionStatus;
  }> {
    const session =
      await this.findOne(
        id,
      );

    const engine =
      this.engines.require(
        id,

        () =>
          new BadRequestException(
            'Session is not started. Call POST /sessions/:sessionId/start first.',
          ),
      );

    if (
      session.status ===
      SessionStatus.READY
    ) {
      throw new BadRequestException(
        'Session is already authenticated, no pairing needed',
      );
    }

    const pairingCode =
      await engine
        .requestPairingCode(
          phoneNumber,
        );

    return {
      pairingCode,
      status:
        session.status,
    };
  }

  getEngine(
    id:
      string,
  ):
    IWhatsAppEngine |
    undefined {
    return this.engines
      .get(
        id,
      );
  }

  /**
   * The engine for a started session, or the documented 400. Routes through engines.require's
   * default onMissing so the wire contract stays byte-identical to the hand-rolled guards this
   * replaces ('Session is not started', exactly as each API surface documented it).
   */
  private requireEngine(
    id:
      string,
  ):
    IWhatsAppEngine {
    return this.engines
      .require(
        id,
      );
  }

  async getGroups(
    id:
      string,
    opts:
      ListOptions = {},
  ): Promise<
    {
      id: string;
      name: string;
      linkedParentJID?:
        string | null;
    }[]
  > {
    await this.findOne(
      id,
    );

    const engine =
      this.requireEngine(
        id,
      );

    const groups =
      await engine
        .getGroups();

    const mapped =
      groups.map(
        g => ({
          id:
            g.id,

          name:
            g.name,

          linkedParentJID:
            g.linkedParentJID,
        }),
      );

    return paginate(
      mapped,
      opts.limit,
      opts.offset,
    );
  }

  async getChats(
    id:
      string,
    opts:
      ListOptions = {},
  ):
    Promise<ChatSummary[]> {
    await this.findOne(
      id,
    );

    const engine =
      this.requireEngine(
        id,
      );

    // Most-recent first, then bound the response window. Sorting before the cap means a capped
    // response is the N newest chats (what clients show first) rather than an arbitrary slice.
    const chats = [
      ...(
        await engine
          .getChats()
      ),
    ].sort(
      (
        a,
        b,
      ) =>
        (
          b.timestamp ||
          0
        ) -
        (
          a.timestamp ||
          0
        ),
    );

    return paginate(
      chats,
      opts.limit,
      opts.offset,
    );
  }

  /**
   * Ask WhatsApp to start reporting a chat's presence. Updates arrive as `presence.update` events;
   * there is no synchronous answer to give here, because presence cannot be queried from either
   * library — only received.
   *
   * The subscription belongs to the connection, so it does not survive a restart or an automatic
   * reconnect and has to be re-issued. That is the engine's contract, not a gateway choice, and the
   * API documents it rather than pretending otherwise by silently replaying subscriptions.
   */
  async subscribeToPresence(
    id:
      string,
    chatId:
      string,
  ):
    Promise<void> {
    await this.findOne(
      id,
    );

    const engine =
      this.requireEngine(
        id,
      );

    return engine
      .subscribeToPresence(
        chatId,
      );
  }

  /**
   * Publish the account's own global presence (appear online/offline). Connection-scoped: the
   * setting resets on reconnect, so callers re-issue it after `session.status` reports one.
   */
  async setOnlinePresence(
    id:
      string,
    available:
      boolean,
  ):
    Promise<void> {
    await this.findOne(
      id,
    );

    const engine =
      this.requireEngine(
        id,
      );

    return engine
      .setOnlinePresence(
        available,
      );
  }

  /**
   * The last presence WhatsApp reported for a chat, or null when none has been — either because the
   * chat was never subscribed, or because nothing has changed since the subscription was made.
   * Deliberately not an error: "nothing reported yet" is a normal state, not a missing resource.
   */
  async getPresence(
    id:
      string,
    chatId:
      string,
  ):
    Promise<
      ChatPresence |
      null
    > {
    await this.findOne(
      id,
    );

    return this.presence
      .get(
        id,
        chatId,
      );
  }

  async sendSeen(
    id:
      string,
    chatId:
      string,
    messageIds?:
      string[],
  ):
    Promise<boolean> {
    await this.findOne(
      id,
    );

    const engine =
      this.requireEngine(
        id,
      );

    return engine.sendSeen(
      chatId,
      messageIds,
    );
  }

  async markUnread(
    id:
      string,
    chatId:
      string,
  ):
    Promise<boolean> {
    await this.findOne(
      id,
    );

    const engine =
      this.requireEngine(
        id,
      );

    return engine
      .markUnread(
        chatId,
      );
  }

  /**
   * Delete every message in a chat, keeping the chat itself. Resolves false when the engine could
   * not act — an unknown chat, or on Baileys a chat with no known history to key the change to.
   */
  async clearChatMessages(
    id:
      string,
    chatId:
      string,
  ):
    Promise<boolean> {
    await this.findOne(
      id,
    );

    const engine =
      this.requireEngine(
        id,
      );

    return engine
      .clearChatMessages(
        chatId,
      );
  }

  /**
   * Archive or unarchive a chat. Resolves false when the engine could not act — on Baileys a chat
   * with no known history has no last message to key the app-state modification to. That is a
   * defined outcome, not an error, so it is reported as `success: false` rather than a 500.
   */
  async archiveChat(
    id:
      string,
    chatId:
      string,
    archive:
      boolean,
  ):
    Promise<boolean> {
    await this.findOne(
      id,
    );

    const engine =
      this.requireEngine(
        id,
      );

    return engine
      .archiveChat(
        chatId,
        archive,
      );
  }

  /**
   * Mute a chat until `muteUntil` (absolute epoch milliseconds), or unmute it with `null`. Unlike
   * archiveChat there is no "engine declined" outcome — the Baileys mute patch is not keyed to the
   * chat's last message — so this resolves void and a failure surfaces as an error.
   */
  async muteChat(
    id:
      string,
    chatId:
      string,
    muteUntil:
      number | null,
  ):
    Promise<void> {
    await this.findOne(
      id,
    );

    const engine =
      this.requireEngine(
        id,
      );

    return engine
      .muteChat(
        chatId,
        muteUntil,
      );
  }

  /**
   * Pin or unpin a chat. Resolves false only when the engine declined — whatsapp-web.js reports
   * WhatsApp's three-pin cap; Baileys cannot see it and always resolves true.
   */
  async pinChat(
    id:
      string,
    chatId:
      string,
    pin:
      boolean,
  ):
    Promise<boolean> {
    await this.findOne(
      id,
    );

    const engine =
      this.requireEngine(
        id,
      );

    return engine
      .pinChat(
        chatId,
        pin,
      );
  }

  async deleteChat(
    id:
      string,
    chatId:
      string,
  ):
    Promise<boolean> {
    await this.findOne(
      id,
    );

    const engine =
      this.requireEngine(
        id,
      );

    return engine
      .deleteChat(
        chatId,
      );
  }

  async sendChatState(
    id:
      string,
    chatId:
      string,
    state:
      ChatState,
  ):
    Promise<void> {
    await this.findOne(
      id,
    );

    const engine =
      this.requireEngine(
        id,
      );

    await engine
      .sendChatState(
        chatId,
        state,
      );
  }

  /**
   * Get overall session statistics for multi-session monitoring.
   *
   * Aggregate endpoints must use the same effective session scope
   * as GET /sessions because they do not contain a :sessionId that
   * ApiKeyGuard can authorize individually.
   */
  async getStats(
    scope:
      SessionScope,
  ): Promise<{
    total: number;
    active: number;
    ready: number;
    disconnected: number;
    byStatus:
      Record<
        string,
        number
      >;
    memoryUsage: {
      heapUsed: number;
      heapTotal: number;
      rss: number;
    };
  }> {
    /**
     * Aggregate in SQL instead of going through findAll(), because
     * findAll() is paginated and therefore cannot safely calculate
     * global counts.
     */
    const query =
      this.sessionRepository
        .createQueryBuilder(
          'session',
        )
        .select(
          'session.status',
          'status',
        )
        .addSelect(
          'COUNT(session.id)',
          'count',
        );

    this.applySessionScope(
      query,
      scope,
    );

    const rows =
      await query
        .groupBy(
          'session.status',
        )
        .getRawMany<{
          status:
            string;
          count:
            string;
        }>();

    const byStatus:
      Record<
        string,
        number
      > = {};

    let total =
      0;

    for (
      const row
      of rows
    ) {
      const count =
        Number(
          row.count,
        ) ||
        0;

      byStatus[
        row.status
      ] =
        count;

      total +=
        count;
    }

    const active =
      await this
        .countActiveSessionsInScope(
          scope,
        );

    const memory =
      process.memoryUsage();

    return {
      total,
      active,

      ready:
        byStatus[
          SessionStatus.READY
        ] ||
        0,

      disconnected:
        byStatus[
          SessionStatus.DISCONNECTED
        ] ||
        0,

      byStatus,

      memoryUsage: {
        heapUsed:
          Math.round(
            memory.heapUsed /
              1024 /
              1024,
          ),

        heapTotal:
          Math.round(
            memory.heapTotal /
              1024 /
              1024,
          ),

        rss:
          Math.round(
            memory.rss /
              1024 /
              1024,
          ),
      },
    };
  }

  /**
   * Count live engines that also fall inside the effective database
   * tenant scope.
   *
   * For OWNER scopes we cannot determine access from the engine ID
   * alone, so the live IDs are intersected with the scoped Session
   * query in the database.
   */
  private async countActiveSessionsInScope(
    scope:
      SessionScope,
  ):
    Promise<number> {
    const activeIds = [
      ...this.engines
        .keys(),
    ];

    if (
      scope.type ===
      SessionScopeType.ALL
    ) {
      return activeIds.length;
    }

    if (
      scope.type ===
        SessionScopeType.NONE ||
      activeIds.length ===
        0
    ) {
      return 0;
    }

    const query =
      this.sessionRepository
        .createQueryBuilder(
          'session',
        )
        .select(
          'session.id',
          'id',
        )
        .where(
          'session.id IN (:...activeSessionIds)',
          {
            activeSessionIds:
              activeIds,
          },
        );

    /**
     * This adds the tenant restrictions using AND.
     *
     * For example OWNER_AND_IDS becomes:
     *
     * active ID
     * AND owner
     * AND allowed session ID
     */
    this.applySessionScope(
      query,
      scope,
    );

    const rows =
      await query
        .getRawMany<{
          id:
            string;
        }>();

    return rows.length;
  }

  /**
   * Check if session is currently active (engine running).
   */
  async reviewRecovery(id:string,actor:string,command?:RecoveryCommand){
    if(!this.ownership||this.shuttingDown) throw new ConflictException({code:'LIFECYCLE_BUSY'});
    const review=await this.ownership.reviewRecovery(id,actor,command,()=>this.shuttingDown||this.hasLocalProxyRuntime(id)||this.isProxyLifecycleBusy(id));
    if(command){
      if(review.result!=='RECOVERED') throw new ConflictException({code:'RECOVERY_STATE_CHANGED',message:'Refresh recovery status.'});
      if ('replayed' in review && review.replayed) return review;
      if (command.reconnect) {
        if (!('canReconnect' in review) || !review.canReconnect || review.generation === undefined ||
            review.proxyVersion === undefined || review.stopped === undefined)
          throw new ConflictException({code:'RECOVERY_STATE_CHANGED'});
        const expected = {generation:review.generation, proxyVersion:review.proxyVersion, stopped:review.stopped};
        const session = await runWithLogOperation({sessionId:id,operationId:command.requestId},
          () => this.startScoped(id, 'SAVED_RECONNECT', expected));
        return {...review, status:session.status, started:true};
      }
      if (!('localProbe' in review) || review.localProbe?.verdict !== 'PROFILE_MISSING_OWNER_DEAD') this.scheduleRestore(id);
    }
    return review;
  }

  restartTarget(id:string) {
    if(this.shuttingDown || this.browserSwitchGate?.draining || !this.ownership?.strictMode ||
      !this.ownership.owns(id)||this.pendingStartAdmissions.has(id)) return;
    const target=this.engineLifecycle.restartAttempt(id);
    if(target?.ownerId===this.ownership.nodeId) return target;
  }

  private readonly restartRuns = new Set<Promise<void>>();
  private readonly lastProbeSuccessAt = new WeakMap<IWhatsAppEngine, string>();
  restartOwned(
    id: string,
    attemptId: string,
    generation: number,
    version: number,
    retired: () => Promise<void>,
    verifying?: () => Promise<void>,
  ){
    const busy=()=>new ConflictException({code:'RESTART_STATE_CHANGED'});
    const run=this.runProxyLifecycleCommand(id,async()=>{
      if(this.restartTarget(id)?.id!==attemptId) throw busy();
      const release=this.browserSwitchGate?.reserveStart();
      try {
        await this.assertNoProxyRetirement(id);
        const row=await this.findOne(id);
        if(row.lifecycleIntent!=='RUN'||row.lifecycleGeneration!==generation||row.proxyConfigVersion!==version||
          this.restartTarget(id)?.id!==attemptId) throw busy();
        // DRAIN retires the exact tracked handle without persisting a user STOP.
        await this.engineLifecycle.stop(id,'DRAIN');
        if (verifying) await verifying();
        await retired();
        await this.assertNoProxyRetirement(id);
        const latest=await this.findOne(id);
        if(this.shuttingDown||this.browserSwitchGate?.draining||!this.ownership?.owns(id)||
          latest.nodeId!==this.ownership.nodeId||latest.lifecycleIntent!=='RUN'||latest.lifecycleGeneration!==generation||
          latest.proxyConfigVersion!==version||latest.status!==SessionStatus.DISCONNECTED) throw busy();
        await this.engineLifecycle.start(id,'ADMIN_RESTART');
      } catch(error) {
        await this.releaseUnlessEngineActive(id);
        throw error;
      } finally {release?.();}
    });
    this.restartRuns.add(run);
    return run.finally(()=>this.restartRuns.delete(run));
  }

  async runtimeCheck(id:string){
    const engine=this.engines.get(id);
    const before=engine?.getStatus();
    const alive=engine && before==='ready' && (!this.ownership?.strictMode || this.ownership.owns(id))
      ? await probeSession(engine) : undefined;
    const checkedAt=new Date().toISOString();
    const row=await this.findOne(id);
    const override=(await this.runtimeStates([row])).get(id);
    const current=this.engines.get(id);
    const stale=current!==engine || current?.getStatus()!==before;
    if (!override && !stale && engine && alive === true) {
      this.lastProbeSuccessAt.set(engine, checkedAt);
    }
    const state=override ?? (stale?'waiting':!current?'offline':alive===true?'connected':alive===false?'unresponsive':'unknown');
    const reason=override==='remote'?'OWNED_ELSEWHERE'
      :override==='required'?'RECOVERY_REQUIRED'
      :override==='waiting'?'LIFECYCLE_PENDING'
      :stale?'ENGINE_CHANGED'
      :!current?'NOT_LOADED'
      :alive===false?'PROBE_FAILED'
      :alive===undefined?'PROBE_UNSUPPORTED'
      :undefined;
    const supportedActions: Array<'refresh'|'start'|'restart'|'review_recovery'>=['refresh'];
    if (override==='required') supportedActions.push('review_recovery');
    else if (!override && !current) supportedActions.push('start');
    else if (!override && current && this.restartTarget(id)) supportedActions.push('restart');
    const lastSuccessfulProbeAt = !stale && current ? this.lastProbeSuccessAt.get(current) : undefined;
    return {
      state,
      checkedAt,
      storedStatus:row.status,
      engineLoaded:!!current,
      ...(reason ? { reason } : {}),
      supportedActions,
      ...(lastSuccessfulProbeAt ? { lastSuccessfulProbeAt } : {}),
    };
  }

  // Read-only projection. Scope is already constrained by the controller.
  async runtimeStates(rows:Session[]) {
    const states = new Map<string, 'required'|'remote'|'waiting'>();
    if (!this.ownership?.strictMode || !rows.length) return states;
    const ids=rows.map(row=>row.id);
    const attempts=await this.dataSource.getRepository(SessionRuntimeAttempt).find({
      where:{sessionId:In(ids),retiredAt:IsNull()},select:{sessionId:true},
    });
    const open=new Set(attempts.map(a=>a.sessionId));
    const jobs=await this.dataSource.getRepository(ProxyReconfigurationJob).find({
      where:[{sessionId:In(ids),retirementRequired:true,retirementVerifiedAt:IsNull()},
             {sessionId:In(ids),action:'STOP_ONLY',retirementVerifiedAt:IsNull()}],select:{sessionId:true},
    });
    const blocked=new Set(jobs.map(j=>j.sessionId));
    const localSingleNode =
      process.env.SESSION_RECOVERY_MODE === 'local-single-node' &&
      !process.env.NODE_URL &&
      process.env.BROWSER_PACKAGE_CLUSTER_MODE !== 'true';
    const strictOwner = /^runtime:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
    for(const row of rows){
      if(this.engines.get(row.id) && this.ownership.owns(row.id)) continue;
      if(row.nodeId && row.leaseExpiresAt && row.leaseExpiresAt>new Date())
        states.set(
          row.id,
          row.nodeId===this.ownership.nodeId
            ? 'waiting'
            : localSingleNode && strictOwner.test(row.nodeId) && row.nodeUrl === null
              ? blocked.has(row.id) ? 'waiting' : 'required'
              : 'remote',
        );
      else if(blocked.has(row.id)) states.set(row.id,'waiting');
      else if(open.has(row.id)) states.set(row.id,'required');
      else if(row.nodeId || ['ready','initializing','qr_ready','authenticating'].includes(row.status)) states.set(row.id,'waiting');
    }
    return states;
  }

  isActive(
    id:
      string,
  ):
    boolean {
    return this.engines
      .has(
        id,
      );
  }

  /**
   * Ids of every session with a live engine — including ones mid-initialization (their engine is not
   * in `engines` yet but will register when start() completes). The infra import pre-flight uses this
   * to refuse a full-replace restore that would orphan a running engine.
   */
  /** Includes pending reconnect and startup, not just registered engines. */
  hasLocalProxyRuntime(id: string): boolean {
    return this.pendingStartAdmissions.has(id) || this.engineLifecycle.isEngineActive(id);
  }

  isProxyLifecycleBusy(id: string): boolean {
    return this.proxyLifecycleCommands.has(id) || this.pendingStartAdmissions.has(id) || this.engineLifecycle.isProxyLifecycleBusy(id);
  }

  /** Negative local safety check only; the job store must prove durable retirement. */
  canReconcileIdleStop(id: string): boolean {
    return !this.isProxyLifecycleBusy(id) && !this.hasLocalProxyRuntime(id);
  }

  async discardVerifiedProxyStopHandle(id: string, generation: number, version: number): Promise<void> {
    if (this.isProxyLifecycleBusy(id)) return;
    await this.runProxyLifecycleCommand(id, () => this.engineLifecycle.discardVerifiedProxyStopHandle(id,generation,version));
  }

  publishCommittedProxyStop(id: string, generation: number, version: number): Promise<void> {
    return this.engineLifecycle.publishCommittedProxyStop(id,generation,version);
  }

  captureProxyStop(id: string) {
    if (this.isProxyLifecycleBusy(id)) return;
    const captured = this.engineLifecycle.captureProxyStop(id);
    if (!captured) return;
    return {
      ...captured,
      retire: () => this.runProxyLifecycleCommand(id, captured.retire),
    };
  }

  async recoverProxyReplacement(id: string, lease: ProxyRestartAdmission['lease']) {
    if (!this.ownership?.owns(id)) throw new ConflictException({code:'PROXY_RESTART_FENCED'});
    return this.runProxyLifecycleCommand(id, () => this.engineLifecycle.recoverProxyReplacement(id, lease));
  }

  /** Internal worker entry point, not a public Start or ownership takeover. The resolver
   * independently verifies the exact job lease and durable predecessor before reserving I/O. */
  async reconcileProxyRestart(id: string, admission: ProxyRestartAdmission): Promise<Session> {
    if (!this.proxyAssignment || !this.ownership?.owns(id) || this.hasLocalProxyRuntime(id))
      throw new ConflictException({code:'PROXY_RESTART_FENCED'});
    const release = this.browserSwitchGate?.reserveStart();
    try {
      return await this.runProxyLifecycleCommand(id, async () => {
        if (!this.ownership?.owns(id) || this.hasLocalProxyRuntime(id)) throw new ConflictException({code:'PROXY_RESTART_FENCED'});
        // One attempt only; no transient retry or ordinary ownership claim can bypass the job.
        const row = await this.engineLifecycle.start(id,'RECONCILE',admission);
        await this.engineLifecycle.assertProxyReplacementCurrent(id,admission.replacementId);
        return row;
      });
    } finally { release?.(); }
  }

  getActiveSessionIds():
    string[] {
    return [...new Set([...this.engines.activeIds(), ...this.pendingStartAdmissions.keys()])];
  }

  /**
   * Stop engines for session ids whose DB row is about to be replaced by an infra import.
   * Owned by the lifecycle service; see SessionEngineLifecycle.stopOrphanEngines().
   */
  async stopOrphanEngines(
    sessionIds:
      string[],
  ): Promise<{
    stopped:
      string[];
    notRunning:
      string[];
    failed:
      string[];
  }> {
    return this.engineLifecycle
      .stopOrphanEngines(
        sessionIds,
      );
  }
}




