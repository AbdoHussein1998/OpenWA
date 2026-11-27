import { browserRollbackRestoreIds } from '../../engine/browser/compatibility/browser-switch-restore';
import { incompatibleBrowserSessions } from '../../engine/browser/compatibility/browser-switch-network';
import { BadRequestException, ConflictException, Injectable, Inject, Optional,
  ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { v3CurrentProductionBlockers } from '../../engine/browser/compatibility/browser-v3-admission-policy';
import { BrowserV2SwitchJournalStore, type BrowserV2SwitchJournal,
  type BrowserV2SwitchPhase } from '../../engine/browser/compatibility/browser-v2-switch-journal';
import { pinBrowserProvider, type BrowserSwitchProviderPin } from '../../engine/browser/compatibility/browser-switch-provider-pin';
import { BrowserManager } from '../../engine/browser/browser.manager';
import { BrowserSwitchGate } from '../../engine/browser/browser-switch-gate';
import { BROWSER_PACKAGE_STORE, type BrowserPackageStore } from '../../engine/browser/package-store';
import type { InstalledBrowserReference, BrowserPackageRecord } from '../../engine/browser/package-store/browser-package-metadata';
import { BrowserV2RuntimeSelector } from '../../engine/browser/runtime/browser-v2-runtime-selector';
import { BrowserV2ReadinessProjection, BROWSER_V2_READINESS } from '../../engine/browser/compatibility/browser-v2-readiness-projection';
import { BrowserInstalledArtifactService } from '../../engine/browser/dependencies/browser-installed-artifact.service';
import { ShutdownService } from '../../common/services/shutdown.service';
import { SessionService } from '../session/session.service';
import { SessionOwnershipService } from '../session/session-ownership.service';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { InfraBrowserService } from './infra-browser.service';
import { InfraBrowserSwitchService } from './infra-browser-switch.service';

function same(a: InstalledBrowserReference | null, b: InstalledBrowserReference): boolean {
  return !!a && a.providerId === b.providerId && a.version === b.version &&
    a.artifactSha256 === b.artifactSha256;
}
const installed = (pin: BrowserSwitchProviderPin): InstalledBrowserReference | null =>
  pin.reference.origin === 'installed-package' ? pin.reference as InstalledBrowserReference : null;

/**
 * I5f single-node, explicit-maintenance switch transaction. No plugin JS may
 * influence these operations. Session drain is fenced and its intent is persisted before stopping engines. Browser feature warnings never override a failed security gate.
 *
 * Runtime boot consumes the journal, while the P6 active pointer is committed
 * ONLY after previously-READY sessions recover on the exact chosen release.
 */
@Injectable()
export class InfraBrowserV2ActivationService {
  private busy = false;
  private readonly journal = new BrowserV2SwitchJournalStore();

  constructor(
    private readonly config: ConfigService,
    private readonly browsers: InfraBrowserService,
    private readonly v1Switch: InfraBrowserSwitchService,
    private readonly browserManager: BrowserManager,
    private readonly sessions: SessionService,
    private readonly ownership: SessionOwnershipService,
    private readonly gate: BrowserSwitchGate,
    private readonly shutdown: ShutdownService,
    @InjectRepository(Session, 'data') private readonly sessionRepo: Repository<Session>,
    @Inject(BROWSER_PACKAGE_STORE) private readonly packages: BrowserPackageStore,
    private readonly artifactPreflight: BrowserInstalledArtifactService,
    private readonly selector: BrowserV2RuntimeSelector,
    @Optional() @Inject(BROWSER_V2_READINESS) private readonly readiness: BrowserV2ReadinessProjection | null,
  ) {}

  private assertEnabled(singleNodeConfirmed = false, recovery = false): void {
    // Rollback/cleanup MUST remain available if the operator disabled new V2
    // activation after a failed restart.
    if (!recovery && process.env.BROWSER_V2_ACTIVATION_ENABLED !== 'true')
      throw new ServiceUnavailableException({ code: 'VERSIONED_ACTIVATION_DISABLED' });
    if (!recovery && (process.platform !== 'linux' || process.env.BROWSER_PACKAGE_CLUSTER_MODE === 'true'))
      throw new ServiceUnavailableException({ code: 'VERSIONED_RUNTIME_NOT_CERTIFIED_ON_HOST' });
    if (!this.readiness && !recovery) throw new ServiceUnavailableException({ code: 'TRUSTED_COMPATIBILITY_NOT_CONFIGURED' });
    if (!singleNodeConfirmed) throw new BadRequestException({ code: 'SINGLE_NODE_MAINTENANCE_CONFIRMATION_REQUIRED' });
    if (this.config.get<string>('engine.type') !== 'whatsapp-web.js')
      throw new ConflictException({ code: 'WRONG_WHATSAPP_ENGINE' });
  }

  private assertIdle(): void {
    if (this.busy) throw new ConflictException({ code: 'VERSIONED_SWITCH_BUSY' });
    if (this.v1Switch.getStatus().phase !== 'idle')
      throw new ConflictException({ code: 'LEGACY_SWITCH_NOT_IDLE' });
  }

  private async assertSingleNode(): Promise<void> {
    const rows = await this.sessionRepo.find({ select: { id: true, nodeId: true, leaseExpiresAt: true } });
    const now = Date.now();
    if (rows.some(row => row.nodeId && row.nodeId !== this.ownership.nodeId &&
        row.leaseExpiresAt && new Date(row.leaseExpiresAt).getTime() > now))
      throw new ConflictException({ code: 'FOREIGN_NODE_SESSION_LEASE' });
  }

  private async trusted(record: BrowserPackageRecord, expectHash?: string): Promise<readonly string[]> {
    // Registry membership is checked before draining and again at journal commit.
    // It is necessary but not sufficient: the existing authenticated report and
    // host admission checks below remain authoritative.
    try {
      const entry = this.browserManager.snapshot().resolveReference(record.reference);
      if (entry.revision !== record.revision || entry.packageState !== record.state)
        throw new Error('STALE_BROWSER_CATALOG_ENTRY');
    } catch { throw new ConflictException({ code: 'VERSIONED_PACKAGE_NOT_REGISTERED' }); }
    if (record.state !== 'compatible' || record.runtimeKind !== 'managed-cdp' ||
        record.profileKind !== 'isolated-volume' || !record.compatibility ||
        (expectHash && record.compatibility.reportSha256 !== expectHash))
      throw new ConflictException({ code: 'VERSIONED_PACKAGE_NOT_READY' });
    if (!this.readiness) throw new ConflictException({ code: 'TRUSTED_COMPATIBILITY_NOT_CONFIGURED' });
    const report = await this.readiness.view(record);
    if (!report.securityReadiness || !report.trustedReportAvailable ||
        !['ready', 'ready-with-warnings'].includes(report.status))
      throw new ConflictException({ code: 'TRUSTED_SECURITY_EVIDENCE_REQUIRED' });
    const contract = await this.artifactPreflight.getLaunchContract(record.reference);
    if (contract.kind !== 'legacy-chromium-v2' && contract.kind !== 'standard-adapter-v1')
      throw new ConflictException({ code: 'RUNTIME_LAUNCH_CONTRACT_UNCERTAIN' });
    if (contract.kind === 'standard-adapter-v1') {
      const blockers = v3CurrentProductionBlockers({
        platform: process.platform, proxyMode: contract.proxyMode,
        durableProfileRoot: process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT,
        featureWarnings: report.warnings,
      });
      if (blockers.length) throw new ConflictException({ code: blockers[0], blockers });
    }
    const preflight = await this.artifactPreflight.inspect(record.reference);
    if (!preflight.runnableOnHost || !preflight.entrypointPath)
      throw new ConflictException({ code: 'VERSIONED_HOST_PREREQUISITES_FAILED' });
    return report.warnings.map(w => w.code);
  }

  private async readySessions(journal: BrowserV2SwitchJournal): Promise<string[]> {
    if (!journal.previouslyReady)
      throw new ConflictException({ code: 'PRE_I5F_JOURNAL_REQUIRES_MANUAL_RECOVERY' });
    const live = this.sessions.getActiveSessionIds();
    if (journal.automaticVerification && journal.previouslyActive?.some(id => !this.sessions.isActive(id)))
      throw new ConflictException({ code: 'BROWSER_CAPTURED_SESSIONS_NOT_RESTORED' });
    // When there were no READY sessions at activation, require a successful
    // live WhatsApp login now; merely booting NestJS cannot certify a browser.
    const expected = journal.phase === 'rollback-restarting' && journal.previouslyActive !== undefined
      ? journal.previouslyReady.filter(id => journal.previouslyActive!.includes(id)) : journal.previouslyReady;
    // Direct rollback with no expected READY sessions can verify the restored pin
    // without forcing an intentionally stopped account to log in. Managed verification
    // still requires live proof when no READY session was captured.
    if (!expected.length && journal.phase === 'rollback-restarting' && !installed(journal.previousProvider)) return [];
    if (!expected.length) {
      const rows = live.length ? await this.sessionRepo.find({ where: live.map(id => ({ id })) }) : [];
      const confirmed = rows.filter(row => row.status === SessionStatus.READY && live.includes(row.id)).map(row => row.id);
      if (!confirmed.length) throw new ConflictException({ code: 'LIVE_WHATSAPP_READY_PROOF_REQUIRED' });
      return confirmed;
    }
    const rows = await this.sessionRepo.find({ where: expected.map(id => ({ id })) });
    const confirmed = rows.filter(row => row.status === SessionStatus.READY && live.includes(row.id)).map(row => row.id);
    if (confirmed.length !== expected.length)
      throw new ConflictException({ code: 'WHATSAPP_SESSIONS_NOT_RECOVERED', ready: confirmed.length,
        expected: expected.length });
    return confirmed;
  }

  private assertSelected(reference: InstalledBrowserReference | null): void {
    const status = this.selector.getStatus();
    if (!status.ready || status.reference?.providerId !== reference?.providerId ||
        status.reference?.version !== reference?.version ||
        status.reference?.artifactSha256 !== reference?.artifactSha256)
      throw new ConflictException({ code: 'RESTARTED_RUNTIME_PIN_NOT_VERIFIED' });
  }

  async status() {
    const journal = this.journal.read();
    return { phase: journal?.phase ?? 'idle', operationId: journal?.operationId ?? null,
      revision: journal?.revision ?? null,
      ...(journal?.automaticVerification ? { automaticVerification: true as const } : {}), previousProvider: journal?.previousProvider ?? null,
      targetProvider: journal?.targetProvider ?? null,
      previouslyReadyCount: journal?.previouslyReady?.length ?? null,
      featureWarningCodes: journal?.featureWarningCodes ?? [],
      currentRuntime: this.selector.getStatus(), activeReference: await this.packages.getActiveReference(),
      activationEnabled: process.env.BROWSER_V2_ACTIVATION_ENABLED === 'true',
      optionalFeaturePolicy: 'warn-only' as const };
  }

  async activate(providerId: string, version: string, artifactSha256: string,
    singleNodeConfirmed: boolean, acknowledgeWarnings: boolean, automaticVerification = false) {
    this.assertEnabled(singleNodeConfirmed);
    this.assertIdle();
    if (!acknowledgeWarnings) throw new BadRequestException({ code: 'BROWSER_WARNINGS_NOT_ACKNOWLEDGED' });
    if (this.journal.read() !== null) throw new ConflictException({ code: 'V2_SWITCH_ALREADY_PENDING' });
    const releaseMaintenance = this.gate.reserveMaintenance();
    this.busy = true;
    const token = randomUUID();
    let fenced = false;
    let committed = false;
    let prepared: BrowserV2SwitchJournal | null = null;
    try {
      await this.assertSingleNode();
      const record = await this.packages.get(providerId, version);
      if (!record || record.reference.artifactSha256 !== artifactSha256)
        throw new ConflictException({ code: 'EXACT_PACKAGE_VERSION_NOT_FOUND' });
      const warningCodes = await this.trusted(record);
      const active = await this.packages.getActiveReference();
      let previous: BrowserSwitchProviderPin;
      if (active) {
        const prior = await this.packages.get(active.providerId, active.version);
        if (!prior || !same(prior.reference, active))
          throw new ConflictException({ code: 'PREVIOUS_PACKAGE_UNAVAILABLE' });
        await this.trusted(prior);
        previous = pinBrowserProvider({ reference: active, displayName: active.providerId,
          runtimeKind: prior.runtimeKind, profileKind: prior.profileKind,
          supportedPlatforms: [], declaredCapabilities: [] }, prior.compatibility!.reportSha256);
      } else {
        const selection = this.browsers.getSelection();
        if (selection.pendingRestart || selection.blockedByPluginOverride)
          throw new ConflictException({ code: 'LEGACY_BROWSER_SETTINGS_UNRESOLVED' });
        const registry = this.browserManager.snapshot();
        previous = pinBrowserProvider(registry.resolveProvider(selection.running.type).descriptor);
      }
      const target = pinBrowserProvider({ reference: record.reference, displayName: providerId,
        runtimeKind: record.runtimeKind, profileKind: record.profileKind,
        supportedPlatforms: [], declaredCapabilities: [] }, record.compatibility!.reportSha256);
      if (previous.reference.origin === 'installed-package' && same(previous.reference as InstalledBrowserReference, record.reference))
        throw new ConflictException({ code: 'VERSION_ALREADY_SELECTED' });
      // I3 cannot enforce session-specific proxies. Refuse to silently bypass them.
      this.gate.begin(token);
      fenced = true;
      const live = this.sessions.getActiveSessionIds();
      const rows = await this.sessionRepo.find({ select: { id: true, status: true, proxyUrl: true, assignedProxyId: true, legacyProxySecretRequired: true, proxyConfigVersion: true } });
      const incompatible = incompatibleBrowserSessions(rows, 'managed-cdp');
      if (incompatible.length)
        throw new ConflictException({ code: 'MANAGED_CDP_PROXY_EGRESS_NOT_SUPPORTED', sessionIds: incompatible });
      if (live.length > 500) throw new ConflictException({ code: 'TOO_MANY_ACTIVE_SESSIONS_FOR_JOURNAL' });
      const ready = rows.filter(row => live.includes(row.id) && row.status === SessionStatus.READY).map(row => row.id);
      if (ready.length > 500) throw new ConflictException({ code: 'TOO_MANY_READY_SESSIONS_FOR_JOURNAL' });
      prepared = await this.journal.prepare({ previousProvider: previous, targetProvider: target,
        featureWarningCodes: warningCodes, previouslyReady: ready, previouslyActive: [...live],
        ...(automaticVerification ? { automaticVerification: true as const } : {}) }, async () => {
        const current = await this.packages.get(providerId, version);
        if (!current || current.revision !== record.revision || !same(current.reference, record.reference))
          throw new ConflictException({ code: 'VERSIONED_PACKAGE_CHANGED_DURING_ACTIVATION' });
        await this.trusted(current, record.compatibility!.reportSha256);
        const rows = await this.sessionRepo.find({ select: { id: true, proxyUrl: true, assignedProxyId: true, legacyProxySecretRequired: true, proxyConfigVersion: true } });
        const incompatible = incompatibleBrowserSessions(rows, 'managed-cdp');
        if (incompatible.length) throw new ConflictException({ code: 'MANAGED_CDP_PROXY_EGRESS_NOT_SUPPORTED', sessionIds: incompatible });
      });
      for (const id of live) await this.sessions.stop(id, 'DRAIN');
      await this.journal.transition(prepared.operationId, prepared.revision, 'restarting', async () => {
        if (this.sessions.getActiveSessionIds().length)
          throw new ConflictException({ code: 'SESSION_DRAIN_LOST' });
        await this.assertSingleNode();
        const current = await this.packages.get(providerId, version);
        if (!current || current.revision !== record.revision || !same(current.reference, record.reference))
          throw new ConflictException({ code: 'VERSIONED_PACKAGE_CHANGED_DURING_ACTIVATION' });
        await this.trusted(current, record.compatibility!.reportSha256);
        const latestRows = await this.sessionRepo.find({ select: { id: true, proxyUrl: true, assignedProxyId: true, legacyProxySecretRequired: true, proxyConfigVersion: true } });
        const incompatible = incompatibleBrowserSessions(latestRows, 'managed-cdp');
        if (incompatible.length) throw new ConflictException({ code: 'MANAGED_CDP_PROXY_EGRESS_NOT_SUPPORTED', sessionIds: incompatible });
      });
      committed = true;
      void this.shutdown.shutdown();
      return { accepted: true as const, restarting: true as const, operationId: prepared.operationId,
        featureWarningCodes: warningCodes, profilePolicy: 'fresh-isolated' as const };
    } catch (error) {
      // Keep prepared intent on disk: a failed drain or publication is recoverable
      // by explicit rollback, not by guessing which sessions should be restarted.
      throw error;
    } finally {
      if (fenced && !committed) this.gate.end(token);
      this.busy = false;
      releaseMaintenance();
    }
  }

  async verify(expectedOperationId?: string) {
    if (this.busy) throw new ConflictException({ code: 'VERSIONED_SWITCH_BUSY' });
    if (this.v1Switch.getStatus().phase !== 'idle') throw new ConflictException({ code: 'LEGACY_SWITCH_NOT_IDLE' });
    const journal = this.journal.read();
    if (!journal || (expectedOperationId !== undefined && journal.operationId !== expectedOperationId) ||
        !['restarting', 'awaiting-verification'].includes(journal.phase))
      throw new ConflictException({ code: 'NO_VERSIONED_ACTIVATION_TO_VERIFY' });
    this.assertEnabled(true);
    const releaseMaintenance = this.gate.reserveMaintenance();
    this.busy = true;
    try {
    if (journal.automaticVerification) await this.assertSingleNode();
    const target = installed(journal.targetProvider)!;
    this.assertSelected(target);
    const record = await this.packages.get(target.providerId, target.version);
    if (!record || !same(record.reference, target)) throw new ConflictException({ code: 'TARGET_VERSION_CHANGED' });
    await this.trusted(record, journal.targetProvider.compatibilityReportSha256);
    const ready = await this.readySessions(journal);
    const advancing = journal.phase === 'restarting'
      ? await this.journal.transition(journal.operationId, journal.revision, 'awaiting-verification',
          async () => { await this.readySessions(journal); }) : journal;
    const existing = await this.packages.getActiveReference();
    if (!same(existing, target))
      await this.packages.recordActivation(target, journal.operationId, installed(journal.previousProvider));
    await this.journal.transition(advancing.operationId, advancing.revision, 'verified', async () => {
      if (!same(await this.packages.getActiveReference(), target))
        throw new ConflictException({ code: 'ACTIVE_VERSION_COMMIT_FAILED' });
    });
    return { verified: true as const, operationId: journal.operationId, readySessions: ready.length,
      featureWarningCodes: journal.featureWarningCodes };
    } finally { this.busy = false; releaseMaintenance(); }
  }

  async rollback(singleNodeConfirmed: boolean) {
    this.assertEnabled(singleNodeConfirmed, true);
    if (this.v1Switch.getStatus().phase !== 'idle') throw new ConflictException({ code: 'LEGACY_SWITCH_NOT_IDLE' });
    if (this.busy) throw new ConflictException({ code: 'VERSIONED_SWITCH_BUSY' });
    if (this.v1Switch.getStatus().phase !== 'idle') throw new ConflictException({ code: 'LEGACY_SWITCH_NOT_IDLE' });
    const journal = this.journal.read();
    if (!journal || !['prepared', 'restarting', 'awaiting-verification', 'verified', 'rollback-prepared'].includes(journal.phase))
      throw new ConflictException({ code: 'VERSIONED_ROLLBACK_NOT_AVAILABLE' });
    const releaseMaintenance = this.gate.reserveMaintenance();
    this.busy = true;
    const token = randomUUID();
    let fenced = false;
    let committed = false;
    try {
      await this.assertSingleNode();
      this.gate.begin(token);
      fenced = true;
      const previous = installed(journal.previousProvider);
      if (previous) {
        const record = await this.packages.get(previous.providerId, previous.version);
        if (!record || !same(record.reference, previous)) throw new ConflictException({ code: 'ROLLBACK_VERSION_CHANGED' });
        await this.trusted(record, journal.previousProvider.compatibilityReportSha256);
      } else {
        const pin = journal.previousProvider;
        const selection = this.browsers.getSelection();
        const descriptor = this.browserManager.snapshot().resolveProvider(pin.reference.providerId).descriptor;
        if (selection.running.type !== pin.reference.providerId || selection.pendingRestart || selection.blockedByPluginOverride ||
            descriptor.reference.version !== pin.reference.version || descriptor.reference.origin !== pin.reference.origin ||
            descriptor.runtimeKind !== pin.runtimeKind || descriptor.profileKind !== pin.profileKind)
          throw new ConflictException({ code: 'ROLLBACK_DIRECT_PROVIDER_CHANGED' });
      }
      const rows = await this.sessionRepo.find({ select: { id: true, proxyUrl: true, assignedProxyId: true, legacyProxySecretRequired: true, proxyConfigVersion: true } });
      const incompatible = incompatibleBrowserSessions(rows, previous ? 'managed-cdp' : 'chromium-direct');
      if (incompatible.length) throw new ConflictException({ code: 'BROWSER_NETWORK_INCOMPATIBLE', sessionIds: incompatible });
      const live = this.sessions.getActiveSessionIds();
      if (live.length > 500) throw new ConflictException({ code: 'TOO_MANY_ACTIVE_SESSIONS_FOR_JOURNAL' });
      const restore = browserRollbackRestoreIds(journal.phase, journal.previouslyActive, live);
      if (restore.length > 500) throw new ConflictException({ code: 'TOO_MANY_ACTIVE_SESSIONS_FOR_JOURNAL' });
      const planned = journal.phase === 'rollback-prepared' ? journal :
        await this.journal.transition(journal.operationId, journal.revision, 'rollback-prepared', async () => {}, restore);
      for (const id of live) await this.sessions.stop(id, 'DRAIN');
      if (this.sessions.getActiveSessionIds().length)
        throw new ConflictException({ code: 'VERSIONED_ROLLBACK_DRAIN_INCOMPLETE' });
      await this.assertSingleNode();
      await this.journal.transition(planned.operationId, planned.revision, 'rollback-restarting', async () => {
        if (this.sessions.getActiveSessionIds().length) throw new Error('SESSION_DRAIN_LOST');
        const latestRows = await this.sessionRepo.find({ select: { id: true, proxyUrl: true, assignedProxyId: true, legacyProxySecretRequired: true, proxyConfigVersion: true } });
        const incompatible = incompatibleBrowserSessions(latestRows, previous ? 'managed-cdp' : 'chromium-direct');
        if (incompatible.length) throw new ConflictException({ code: 'BROWSER_NETWORK_INCOMPATIBLE', sessionIds: incompatible });
      }, restore);
      committed = true;
      void this.shutdown.shutdown();
      return { accepted: true as const, restarting: true as const, operationId: journal.operationId };
    } catch (error) {
      // Preserve rollback-prepared for retry. Admission remains fail-closed.
      throw error;
    } finally {
      if (fenced && !committed) this.gate.end(token);
      this.busy = false;
      releaseMaintenance();
    }
  }

  async verifyRollback(expectedOperationId?: string) {
    if (this.busy) throw new ConflictException({ code: 'VERSIONED_SWITCH_BUSY' });
    if (this.v1Switch.getStatus().phase !== 'idle') throw new ConflictException({ code: 'LEGACY_SWITCH_NOT_IDLE' });
    const journal = this.journal.read();
    if (!journal || (expectedOperationId !== undefined && journal.operationId !== expectedOperationId) || journal.phase !== 'rollback-restarting')
      throw new ConflictException({ code: 'NO_VERSIONED_ROLLBACK_TO_VERIFY' });
    this.assertEnabled(true, true);
    const releaseMaintenance = this.gate.reserveMaintenance();
    this.busy = true;
    try {
    if (journal.automaticVerification) await this.assertSingleNode();
    const previous = installed(journal.previousProvider);
    this.assertSelected(previous);
    if (previous) {
      const record = await this.packages.get(previous.providerId, previous.version);
      if (!record || !same(record.reference, previous)) throw new ConflictException({ code: 'ROLLBACK_VERSION_CHANGED' });
      await this.trusted(record, journal.previousProvider.compatibilityReportSha256);
    } else {
      const snap = this.browserManager.snapshot();
      const p = journal.previousProvider;
      const descriptor = snap.resolveProvider(p.reference.providerId).descriptor;
      if (descriptor.reference.version !== p.reference.version ||
          descriptor.reference.origin !== p.reference.origin ||
          descriptor.runtimeKind !== p.runtimeKind || descriptor.profileKind !== p.profileKind)
        throw new ConflictException({ code: 'LEGACY_ROLLBACK_PROVIDER_CHANGED' });
    }
    const ready = await this.readySessions(journal);
    const current = await this.packages.getActiveReference();
    if (previous) {
      if (!same(current, previous)) await this.packages.recordActivation(previous, journal.operationId, current);
    } else if (current) {
      if (!same(current, installed(journal.targetProvider)!))
        throw new ConflictException({ code: 'ACTIVE_POINTER_NOT_ROLLBACK_TARGET' });
      await this.packages.recordDeactivation(journal.operationId, current);
    }
    await this.journal.transition(journal.operationId, journal.revision, 'rolled-back', async () => {
      const now = await this.packages.getActiveReference();
      if ((previous && !same(now, previous)) || (!previous && now !== null))
        throw new ConflictException({ code: 'ROLLBACK_POINTER_COMMIT_FAILED' });
    });
    return { rolledBack: true as const, operationId: journal.operationId, readySessions: ready.length };
    } finally { this.busy = false; releaseMaintenance(); }
  }

  /** The terminal journal protects rollback artifacts until the administrator
   * explicitly drains sessions and clears its pins. No session may be running. */
  async clearTerminal(singleNodeConfirmed: boolean) {
    this.assertEnabled(singleNodeConfirmed, true);
    if (this.v1Switch.getStatus().phase !== 'idle') throw new ConflictException({ code: 'LEGACY_SWITCH_NOT_IDLE' });
    if (this.busy) throw new ConflictException({ code: 'VERSIONED_SWITCH_BUSY' });
    const releaseMaintenance = this.gate.reserveMaintenance();
    this.busy = true;
    const token = randomUUID();
    let fenced = false;
    try {
    this.gate.begin(token); fenced = true;
    await this.assertSingleNode();
    const journal = this.journal.read();
    if (!journal || !['verified', 'rolled-back', 'aborted'].includes(journal.phase))
      throw new ConflictException({ code: 'VERSIONED_JOURNAL_NOT_TERMINAL' });
    await this.journal.clearTerminal(journal.operationId, async () => {
      if (this.sessions.getActiveSessionIds().length)
        throw new ConflictException({ code: 'STOP_SESSIONS_BEFORE_CLEARING_RECOVERY_JOURNAL' });
    });
    return { cleared: true as const, operationId: journal.operationId };
    } finally { if (fenced) this.gate.end(token); this.busy = false; releaseMaintenance(); }
  }
}
