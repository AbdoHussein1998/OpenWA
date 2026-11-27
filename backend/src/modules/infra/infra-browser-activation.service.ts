import { BadRequestException, ConflictException, Injectable, Optional, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { ShutdownService } from '../../common/services/shutdown.service';
import { BrowserManager } from '../../engine/browser/browser.manager';
import { sameBrowserReference, type BrowserPackageReference } from '../../engine/browser/contracts/browser-package-reference';
import { InfraBrowserService } from './infra-browser.service';
import { InfraBrowserSwitchService, type BrowserMigrationMode } from './infra-browser-switch.service';
import { InfraBrowserV2ActivationService } from './infra-browser-v2-activation.service';
import { automaticVerificationTask, automaticVerificationFailure, type AutomaticVerificationTask } from './browser-automatic-verification';

/** Unified administrative entry point. The two durable journal formats remain
 * authoritative during migration; do not invent a second active pointer. */
@Injectable()
export class InfraBrowserActivationService implements OnApplicationBootstrap, OnModuleDestroy {
  private verificationTimer?: NodeJS.Timeout;
  private verificationRun?: Promise<void>;
  private stopping = false;
  private lastVerificationFailure?: { operationId: string; code: string };

  constructor(private readonly registry: BrowserManager, private readonly browsers: InfraBrowserService,
    private readonly direct: InfraBrowserSwitchService, private readonly managed: InfraBrowserV2ActivationService,
    @Optional() private readonly shutdown?: ShutdownService) {}

  onApplicationBootstrap(): void {
    // Keep bootstrap nonblocking: WhatsApp session restoration is also detached.
    if (this.verificationTimer || this.stopping) return;
    this.verificationTimer = setInterval(() => {
      if (this.stopping || this.shutdown?.isShuttingDown() || this.verificationRun) return;
      this.verificationRun = this.resumeAutomaticVerification().finally(() => { this.verificationRun = undefined; });
    }, 5000);
    this.verificationTimer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    if (this.verificationTimer) clearInterval(this.verificationTimer);
    this.verificationTimer = undefined;
    await this.verificationRun;
  }

  private async resumeAutomaticVerification(): Promise<void> {
    let task: AutomaticVerificationTask | null = null;
    try {
      task = automaticVerificationTask(await this.status());
      if (!task || this.stopping || this.shutdown?.isShuttingDown()) return;
      // The strategy rechecks operation ID, phase and maintenance lock before
      // committing. A stale tick cannot verify a new operation.
      if (task.strategy === 'managed-cdp') {
        if (task.rollback) await this.managed.verifyRollback(task.operationId);
        else await this.managed.verify(task.operationId);
      } else {
        if (task.rollback) await this.direct.verifyRollback(task.operationId);
        else await this.direct.verify(task.operationId);
      }
      this.lastVerificationFailure = undefined;
    } catch (error) {
      // Keep durable intent and allow manual recovery. Do not turn an arbitrary
      // readiness/DB exception into a destructive automatic rollback.
      if (task) this.lastVerificationFailure = { operationId: task.operationId, code: automaticVerificationFailure(error) };
    }
  }

  async status() {
    const direct = this.direct.getStatus();
    const managed = await this.managed.status();
    if (direct.phase !== 'idle' && managed.phase !== 'idle')
      throw new ConflictException({ code: 'BROWSER_SWITCH_JOURNALS_CONFLICT' });
    const strategy = managed.phase !== 'idle' ? 'managed-cdp' as const : direct.phase !== 'idle' ? 'chromium-direct' as const : null;
    const journal = strategy === 'managed-cdp' ? managed : direct;
    const failure = this.lastVerificationFailure;
    return { strategy, direct, managed,
      ...(journal.automaticVerification && journal.operationId && failure && failure.operationId === journal.operationId &&
        ['restarting', 'awaiting-verification', 'rollback-restarting'].includes(journal.phase)
        ? { automaticVerificationPendingReason: failure.code } : {}) };
  }

  async activate(reference: BrowserPackageReference, singleNodeConfirmed: boolean,
    mode: BrowserMigrationMode, acknowledgeWarnings: boolean) {
    if (!singleNodeConfirmed) throw new BadRequestException({ code: 'SINGLE_NODE_MAINTENANCE_CONFIRMATION_REQUIRED' });
    const snapshot = this.registry.snapshot();
    let entry;
    try { entry = snapshot.resolveReference(reference); }
    catch { throw new ConflictException({ code: 'BROWSER_REFERENCE_NOT_REGISTERED' }); }
    if (!sameBrowserReference(entry.descriptor.reference, reference))
      throw new ConflictException({ code: 'BROWSER_REFERENCE_NOT_REGISTERED' });
    // An unchanged exact selection must not drain sessions or clear retained
    // rollback pins. Require a settled journal and a consistent loaded runtime.
    const current = await this.status();
    const currentJournal = current.strategy === 'managed-cdp' ? current.managed : current.direct;
    const runtime = current.managed.currentRuntime;
    if (['idle', 'verified', 'rolled-back', 'aborted'].includes(currentJournal.phase) && runtime?.ready) {
      if (reference.origin === 'installed-package' && entry.descriptor.runtimeKind === 'managed-cdp' && current.managed.activeReference && runtime.reference &&
          sameBrowserReference(current.managed.activeReference, reference) && sameBrowserReference(runtime.reference, reference))
        return { accepted: true as const, restarting: false as const, unchanged: true as const };
      if (reference.origin === 'built-in' && entry.descriptor.runtimeKind === 'chromium-direct' && current.managed.activeReference === null && runtime.reference === null) {
        const selection = this.browsers.getSelection();
        if (!selection.pendingRestart && !selection.blockedByPluginOverride && selection.running?.type === reference.providerId)
          return { accepted: true as const, restarting: false as const, unchanged: true as const };
      }
    }
    if (reference.origin === 'installed-package') {
      if (entry.descriptor.runtimeKind !== 'managed-cdp' || mode !== 'fresh' || !reference.artifactSha256)
        throw new BadRequestException({ code: 'MANAGED_BROWSER_REQUIRES_FRESH_ISOLATED_PROFILE' });
      return this.managed.activate(reference.providerId, reference.version, reference.artifactSha256,
        singleNodeConfirmed, acknowledgeWarnings, true);
    }
    if (reference.origin !== 'built-in' || entry.descriptor.runtimeKind !== 'chromium-direct')
      throw new ConflictException({ code: 'BROWSER_ORIGIN_NOT_SUPPORTED_BY_UNIFIED_ACTIVATION' });
    // The existing configuration endpoint owns path validation and staging.
    // Never silently replace a different saved target with this request.
    const selection = this.browsers.getSelection();
    if (selection.configured.type !== reference.providerId)
      throw new ConflictException({ code: 'BROWSER_TARGET_CONFIGURATION_NOT_STAGED' });
    return this.direct.activate(mode, singleNodeConfirmed, true);
  }

  async verify() {
    const status = await this.status();
    if (status.strategy === 'managed-cdp') return status.managed.phase === 'rollback-restarting'
      ? this.managed.verifyRollback(status.managed.operationId ?? undefined) : this.managed.verify(status.managed.operationId ?? undefined);
    if (status.strategy === 'chromium-direct') return status.direct.phase === 'rollback-restarting'
      ? this.direct.verifyRollback(status.direct.operationId) : this.direct.verify(status.direct.operationId);
    throw new ConflictException({ code: 'NO_BROWSER_ACTIVATION_TO_VERIFY' });
  }

  async clearTerminal(singleNodeConfirmed: boolean) {
    const status = await this.status();
    if (status.strategy === 'managed-cdp') return this.managed.clearTerminal(singleNodeConfirmed);
    if (status.strategy === 'chromium-direct') return this.direct.clearTerminal(singleNodeConfirmed);
    throw new ConflictException({ code: 'NO_BROWSER_ACTIVATION_JOURNAL' });
  }

  async rollback(singleNodeConfirmed: boolean) {
    const status = await this.status();
    if (status.strategy === 'managed-cdp') return this.managed.rollback(singleNodeConfirmed);
    if (status.strategy === 'chromium-direct') return this.direct.rollback(singleNodeConfirmed);
    throw new ConflictException({ code: 'NO_BROWSER_ACTIVATION_TO_ROLLBACK' });
  }
}
