import { BrowserPackageLifecycle } from '../../engine/browser/package-store/browser-package-lifecycle';
import type { BrowserSwitchGate } from '../../engine/browser/browser-switch-gate';
import { createLogger, LogLevel } from '../../common/services/logger.service';
import { lifecycleEvent } from '../../common/services/logging/log-lifecycle';
import { performance } from 'node:perf_hooks';
import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional, ServiceUnavailableException, OnModuleInit } from '@nestjs/common';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { browserV3HostDiagnostics } from '../../engine/browser/platform/browser-v3-host-diagnostics';
import { v3CurrentProductionBlockers } from '../../engine/browser/compatibility/browser-v3-admission-policy';
import { BrowserInstalledArtifactService, BrowserDependencyReceiptRepository } from '../../engine/browser/dependencies/browser-installed-artifact.service';
import { BrowserDependencyError } from '../../engine/browser/dependencies/browser-dependency-contracts';
import { BrowserInstallReadinessChecks } from '../../engine/browser/package-install/browser-install-readiness';
import { BrowserPackageInstallJobs } from '../../engine/browser/package-install/browser-install-job.coordinator';
import { BrowserPackageInstallError } from '../../engine/browser/package-install/browser-package-v2.schema';
import { BrowserPackageStoreError, assertPackageIdentity } from '../../engine/browser/package-store/browser-package-metadata';
import type { BrowserPackageStore } from '../../engine/browser/package-store/browser-package-store';
import { isTerminalBrowserInstallState, type BrowserInstallJob } from '../../engine/browser/package-store/browser-install-job';
import type { BrowserPackageRecord } from '../../engine/browser/package-store/browser-package-metadata';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/entities/audit-log.entity';
import { browserUploadRequestLimit } from '../../config/browser-upload-admission';
import { browserUploadPlatformPolicy } from '../../engine/browser/package-install/browser-upload-platform-policy';
import { configuredBrowserUploadLimit, configuredBrowserUploadSlots } from '../../engine/browser/package-install/browser-v3-upload-spool';
import { BrowserV2ReadinessProjection } from '../../engine/browser/compatibility/browser-v2-readiness-projection';
import type { BrowserCompatibilityRunner } from '../../engine/browser/compatibility/browser-compatibility-runner';
import { randomUUID } from 'node:crypto';
import { BrowserPublisherTrustStore, type PublisherTrustRegistry, type PublisherKey } from '../../engine/browser/package-install/browser-package-signature.service';

import { BrowserPluginSettings } from '../../engine/browser/package-install/browser-plugin-settings';

/** Admin-only projection: no local filesystem roots, uploaded bytes or trust material. */
@Injectable()
export class InfraBrowserV2PackagesService implements OnModuleInit {
  private readonly verificationLogger = createLogger('BrowserCompatibility');
  constructor(private readonly jobs: BrowserPackageInstallJobs,
    private readonly packages: BrowserPackageStore,
    @Optional() private readonly audit?: AuditService,
    @Optional() private readonly artifactPreflight?: BrowserInstalledArtifactService,
    @Optional() private readonly trustedReadiness?: BrowserV2ReadinessProjection,
    @Optional() private readonly verifier?: BrowserCompatibilityRunner,
    @Optional() private readonly switchGate?: BrowserSwitchGate) {}

  async onModuleInit(): Promise<void> {
    this.jobs.subscribe(event => {
      if (!isTerminalBrowserInstallState(event.state) || event.state === 'cancelled') return;
      void this.audit?.logInfo(['complete', 'ready', 'blocked'].includes(event.state) ? AuditAction.BROWSER_PLUGIN_INSTALL_COMPLETED :
        AuditAction.BROWSER_PLUGIN_INSTALL_FAILED, {
        metadata: { jobId: event.jobId, revision: event.revision, state: event.state,
          ...(event.code ? { reasonCode: event.code } : {}), artifactPublished: event.artifactPublished === true },
      });
    });
    // Observe recovery outcomes too; never steal an interrupted install lease.
    await this.jobs.recoverInterruptedJobs();
  }


  /** I5 capability negotiation. This is advisory UI discovery, not authorization. */
  capabilities() {
    const settings = this.installationSettings();
    const installationEnabled = settings.installationEnabled;
    const maxZipBytes = configuredBrowserUploadLimit();
    const uploadPlatform = browserUploadPlatformPolicy();
    return {
      schemaVersion: 1 as const,
      automaticInstallationReadiness: true,
      installationEnabled,
      installationSettings: settings,
      catalogInstallEnabled: installationEnabled,
      installPreviewEnabled: false,
      hostPreflightEnabled: !!this.artifactPreflight,
      v3ReadinessRecheckEnabled: !!this.artifactPreflight,
      permissionPreparationEnabled: installationEnabled && !!this.artifactPreflight,
      compatibilityVerificationEnabled: process.env.BROWSER_V2_VERIFICATION_ENABLED === 'true' && !!this.verifier,
      trustedCompatibilityReportsEnabled: !!this.trustedReadiness,
      activationPreviewEnabled: true,
      versionedActivationStatusEnabled: true,
      versionedActivationEnabled: process.env.BROWSER_V2_ACTIVATION_ENABLED === 'true' &&
        process.platform === 'linux' && process.env.BROWSER_PACKAGE_CLUSTER_MODE !== 'true' &&
        !!this.trustedReadiness && !!this.artifactPreflight,
      disableOrRemoveEnabled: !!this.switchGate && process.env.BROWSER_PACKAGE_CLUSTER_MODE !== 'true',
      enablePackageEnabled: !!this.switchGate && !!this.artifactPreflight && process.env.BROWSER_PACKAGE_CLUSTER_MODE !== 'true',
      physicalRemovalEnabled: false,
      failedStagingCleanupEnabled: !!this.switchGate && process.platform === 'linux' && process.env.BROWSER_PACKAGE_CLUSTER_MODE !== 'true',
      jobEventStreamingEnabled: false,
      maxSignedZipBytes: maxZipBytes,
      unifiedUploadEnabled: installationEnabled && uploadPlatform.supported,
      unifiedUploadPlatformBlocker: uploadPlatform.blocker,
      maxUnifiedZipBytes: maxZipBytes,
      maxUnifiedRequestBytes: browserUploadRequestLimit(maxZipBytes),
      unifiedUploadRequiresContentLength: true as const,
      unifiedUploadSlots: configuredBrowserUploadSlots(),
      supportedPluginSchemaVersions: [3] as const,
      // Distinct from historical V2 verifier/activation flags. This is diagnostic only.
      v3Runtime: browserV3HostDiagnostics(),
      optionalFeaturePolicy: 'warn-only' as const,
    };
  }

  private assertValidIdentity(providerId: string, version: string): void {
    try { assertPackageIdentity(providerId, version); }
    catch (error) { this.mapError(error); }
  }

  /**
   * A metadata digest alone is never a compatibility report. Only the I4
   * private HMAC reader + current dependency fingerprint can supply evidence.
   */
  async compatibility(providerId: string, version: string) {
    this.assertValidIdentity(providerId, version);
    const record = await this.packages.get(providerId, version);
    if (!record) throw new NotFoundException({ code: 'PACKAGE_NOT_FOUND' });
    if (this.trustedReadiness) return this.trustedReadiness.view(record);
    return {
      providerId, version, artifactSha256: record.reference.artifactSha256,
      state: record.state, status: 'verification-not-configured' as const,
      reasonCode: 'TRUSTED_REPORT_READER_NOT_CONNECTED',
      recordedEvidence: !!record.compatibility, trustedReportAvailable: false,
      securityReadiness: false, activationEligible: false,
      warnings: [], checks: [], optionalFeaturePolicy: 'warn-only' as const,
    };
  }

  /**
   * Admin-only, host-controlled verification. This is a synchronous bounded
   * operation, not self-attestation by a plugin. A non-stealable verification
   * lease remains recorded if native process shutdown cannot be established.
   */
  async verify(providerId: string, version: string) {
    if (process.env.BROWSER_V2_VERIFICATION_ENABLED !== 'true' || !this.verifier)
      throw new ServiceUnavailableException({ code: 'BROWSER_COMPATIBILITY_VERIFIER_NOT_CONFIGURED' });
    this.assertValidIdentity(providerId, version);
    const record = await this.packages.get(providerId, version);
    if (!record) throw new NotFoundException({ code: 'PACKAGE_NOT_FOUND' });
    if (record.runtimeKind !== 'managed-cdp')
      throw new BadRequestException({ code: 'VERIFIER_RUNTIME_UNSUPPORTED' });
    if (!this.artifactPreflight) throw new ServiceUnavailableException({ code: 'VERIFIED_LAUNCH_CONTRACT_NOT_AVAILABLE' });
    const contract = await this.artifactPreflight.getLaunchContract(record.reference).catch(() => {
      throw new ServiceUnavailableException({ code: 'VERIFIED_LAUNCH_CONTRACT_NOT_AVAILABLE' });
    });
    if (contract.kind === 'standard-adapter-v1') {
      const blockers = v3CurrentProductionBlockers({ platform: process.platform, proxyMode: contract.proxyMode,
        durableProfileRoot: process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT, featureWarnings: [] });
      if (blockers.length) throw new ServiceUnavailableException({ code: blockers[0], blockers });
    }
    const id = randomUUID();
    const reference = record.reference;
    const started = performance.now();
    lifecycleEvent(this.verificationLogger, LogLevel.INFO, 'browser.verification.started', 'verifyBrowser', 'Compatibility verification started', { browserProviderId: providerId, pluginVersion: version, verificationId: id, status: 'started' });
    try {
      const result = await this.verifier.verify({
        reference,
        descriptor: { reference, displayName: providerId,
          runtimeKind: record.runtimeKind, profileKind: record.profileKind,
          supportedPlatforms: [{ os: process.platform as 'linux', arch: process.arch as 'x64' | 'arm64' | 'arm' | 'ia32' }],
          declaredCapabilities: [] },
        lease: { ownerToken: 'verification-' + id, sessionId: 'verify-' + id.slice(0, 32),
          profileIdentity: 'verification-' + id,
          assertCurrent: async () => {
            const present = await this.packages.get(providerId, version);
            if (!present || present.reference.artifactSha256 !== reference.artifactSha256 ||
                !['installed', 'available', 'compatible'].includes(present.state))
              throw new BrowserPackageInstallError('VERIFICATION_PIN_CHANGED');
          } },
      });
      lifecycleEvent(this.verificationLogger, result.activationEligible ? LogLevel.INFO : LogLevel.WARN, 'browser.verification.returned', 'verifyBrowser', 'Compatibility verifier returned', { browserProviderId: providerId, pluginVersion: version, verificationId: id, testRunId: result.testRunId, activationEligible: result.activationEligible, state: result.updatedPackageState, elapsedMs: performance.now()-started });
      await this.audit?.logInfo(AuditAction.BROWSER_PLUGIN_DEPENDENCY_PREPARED, {
        metadata: { providerId, version, artifactSha256: reference.artifactSha256,
          testRunId: result.testRunId, state: result.updatedPackageState,
          activationEligible: result.activationEligible, operation: 'verification' },
      });
      return { providerId, version, testRunId: result.testRunId,
        state: result.updatedPackageState, securityAndProtocolEligible: result.activationEligible,
        // A signed-artifact/CDP probe does not test real WhatsApp authentication,
        // IndexedDB restoration or OS containment. Never label it production certified.
        productionWhatsAppEligible: false as const,
        checks: result.checks, warnings: result.assessment?.warnings ?? [] };
    } catch (error) {
      lifecycleEvent(this.verificationLogger, LogLevel.ERROR, 'browser.verification.failed', 'verifyBrowser', 'Compatibility verification or follow-up rejected', { browserProviderId: providerId, pluginVersion: version, verificationId: id, elapsedMs: performance.now()-started, status: 'failed', reasonCode: 'BROWSER_VERIFICATION_FAILED' });
      // No untrusted process error text or filesystem paths are returned to callers.
      if (error instanceof NotFoundException || error instanceof BadRequestException) throw error;
      throw new ConflictException({ code: 'BROWSER_VERIFICATION_FAILED' });
    }
  }

  /** Read-only exact-version activation preview. Never drains or changes settings. */
  async activationPreview(providerId: string, version: string) {
    this.assertValidIdentity(providerId, version);
    const before = await this.packages.get(providerId, version);
    if (!before) throw new NotFoundException({ code: 'PACKAGE_NOT_FOUND' });
    const compatibility = await this.compatibility(providerId, version);
    let hostRunnable = false;
    let hostFindings: readonly { code: string; severity: string }[] = [];
    let hostReason: string | undefined;
    if (this.artifactPreflight && ['installed', 'available', 'compatible'].includes(before.state)) {
      try {
        const receipt = await this.artifactPreflight.inspect(before.reference);
        hostRunnable = receipt.runnableOnHost;
        hostFindings = receipt.findings.map(({ code, severity }) => ({ code, severity }));
      } catch { hostReason = 'HOST_VERIFICATION_FAILED'; }
    } else hostReason = 'HOST_VERIFICATION_UNAVAILABLE';
    // Preview and activation must apply the identical V3 eligibility rules.
    // Missing or invalid contract evidence blocks instead of silently
    // presenting a candidate as production-ready.
    const v3Blockers: string[] = [];
    if (this.artifactPreflight?.getLaunchContract &&
        ['installed', 'available', 'compatible'].includes(before.state)) {
      try {
        const contract = await this.artifactPreflight.getLaunchContract(before.reference);
        if (contract.kind === 'standard-adapter-v1') {
          v3Blockers.push(...v3CurrentProductionBlockers({
            platform: process.platform,
            proxyMode: contract.proxyMode,
            durableProfileRoot: process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT,
            featureWarnings: compatibility.warnings ?? [],
          }));
        } else if (contract.kind !== 'legacy-chromium-v2') {
          v3Blockers.push('VERIFIED_LAUNCH_CONTRACT_NOT_AVAILABLE');
        }
      } catch { v3Blockers.push('VERIFIED_LAUNCH_CONTRACT_NOT_AVAILABLE'); }
    } else v3Blockers.push('VERIFIED_LAUNCH_CONTRACT_NOT_AVAILABLE');
    // Detect replacement/reassessment races before presenting a version-specific preview.
    const after = await this.packages.get(providerId, version);
    const unchanged = !!after && after.revision === before.revision &&
      after.reference.artifactSha256 === before.reference.artifactSha256;
    const blockers = [
      ...(!unchanged ? ['PACKAGE_CHANGED_DURING_PREVIEW'] : []),
      ...(before.state !== 'compatible' ? ['PACKAGE_NOT_COMPATIBLE'] : []),
      ...(before.runtimeKind !== 'managed-cdp' || before.profileKind !== 'isolated-volume'
        ? ['UNSUPPORTED_RUNTIME_OR_PROFILE'] : []),
      ...(!compatibility.securityReadiness ? [compatibility.reasonCode || 'SECURITY_READINESS_NOT_PROVEN'] : []),
      ...(!hostRunnable ? [hostReason || 'HOST_NOT_RUNNABLE'] : []),
      ...v3Blockers,
      ...(process.env.BROWSER_V2_ACTIVATION_ENABLED === 'true' && process.platform === 'linux' &&
          process.env.BROWSER_PACKAGE_CLUSTER_MODE !== 'true' && !!this.trustedReadiness
        ? [] : ['VERSIONED_RUNTIME_NOT_ENABLED']),
    ];
    return {
      providerId, version, artifactSha256: before.reference.artifactSha256,
      runtimeKind: before.runtimeKind, profileKind: before.profileKind,
      compatibilityStatus: compatibility.status, hostRunnable,
      hostFindings, warnings: compatibility.warnings, blockers,
      mayActivate: blockers.length === 0, noSessionsChanged: true as const,
    };
  }

  private mapError(error: unknown): never {
    const code = error instanceof BrowserPackageInstallError || error instanceof BrowserPackageStoreError || error instanceof BrowserDependencyError
      ? error.code : 'INSTALL_FAILED';
    if (['PACKAGE_EXISTS', 'PACKAGE_IN_USE', 'INVALID_STATE', 'CLEANUP_PACKAGE_PROTECTED', 'IDEMPOTENCY_CONFLICT', 'INSTALLATION_LEASE_BUSY', 'PUBLICATION_ALREADY_STARTED',
      'INSTALL_QUEUE_FULL', 'LOCK_BUSY', 'JOB_UPDATE_BUSY', 'JOB_STATE_CHANGED', 'PUBLISHER_ALREADY_ENROLLED', 'PUBLISHER_KEY_ALREADY_ENROLLED', 'PUBLISHER_REPLACEMENT_KEY_REQUIRED', 'PUBLISHER_NO_ACTIVE_KEY', 'PUBLISHER_EMBEDDED_KEY_ALREADY_KNOWN'].includes(code)) throw new ConflictException({ code });
    if (['CLUSTER_INSTALL_UNSUPPORTED', 'LOCK_SCOPE_UNSUPPORTED', 'CORRUPT_METADATA', 'JOB_METADATA_CORRUPT', 'STORAGE_UNSAFE', 'TRUST_STORE_INVALID', 'PLUGIN_SETTINGS_INVALID', 'PLUGIN_INSTALL_DISABLED', 'PLUGIN_INSTALL_DEPLOYMENT_DISABLED', 'INSTALL_SPACE_INSUFFICIENT', 'JOB_STORAGE_UNSAFE', 'JOB_UPLOAD_CLEANUP_FAILED', 'JOB_UPLOAD_CONFLICT'].includes(code))
      throw new ServiceUnavailableException({ code });
    if (code === 'JOB_NOT_FOUND' || code === 'PACKAGE_NOT_FOUND') throw new NotFoundException({ code });
    if (code === 'LEGACY_PLUGIN_FORMAT_UNSUPPORTED')
      throw new BadRequestException({ code, message: 'New browser plugins must use a signed V3 ZIP (schemaVersion 3, pluginApiMajor 2).' });
    if (code === 'USE_STREAMING_V3_UPLOAD')
      throw new BadRequestException({ code, message: 'Use POST /infra/browsers/plugins/install with a signed V3 ZIP.' });
    throw new BadRequestException({ code });
  }

  private settings(): BrowserPluginSettings {
    return new BrowserPluginSettings(path.dirname(this.jobs.repository.directory));
  }
  installationSettings() {
    try { return this.settings().view(); } catch (error) { return this.mapError(error); }
  }
  async updateInstallationSettings(body: { installationRequested?: boolean; confirmed?: boolean }) {
    if (body?.confirmed !== true || typeof body.installationRequested !== 'boolean' || Object.keys(body).length !== 2)
      throw new BadRequestException({ code: 'PLUGIN_SETTINGS_INVALID' });
    try {
      const settings = await this.settings().setInstallationRequested(body.installationRequested);
      await this.audit?.logInfo(AuditAction.BROWSER_PLUGIN_SETTINGS_UPDATED, { metadata: { installationRequested: settings.installationRequested } });
      return settings;
    } catch (error) { return this.mapError(error); }
  }
  assertEnabled(): void {
    try { this.settings().assertEnabled(); } catch (error) { this.mapError(error); }
  }
  private publisherTrust(): BrowserPublisherTrustStore {
    return new BrowserPublisherTrustStore(path.dirname(this.jobs.repository.directory));
  }
  publishers() {
    try { return this.publisherTrust().list(); } catch (error) { return this.mapError(error); }
  }
  async enrollPublisher(body: { registry?: PublisherTrustRegistry; confirmed?: boolean }) {
    this.assertEnabled();
    if (body?.confirmed !== true || !body.registry) throw new BadRequestException({ code: 'PUBLISHER_APPROVAL_REQUIRED' });
    try {
      await this.publisherTrust().enroll(body.registry);
      await this.audit?.logInfo(AuditAction.BROWSER_PLUGIN_PUBLISHER_ENROLLED, { metadata: { publisherId: Object.keys(body.registry)[0] } });
      return this.publishers();
    }
    catch (error) { return this.mapError(error); }
  }
  async addPublisherKey(id: string, body: { key?: PublisherKey; confirmed?: boolean }) {
    this.assertEnabled();
    if (body?.confirmed !== true || !body.key) throw new BadRequestException({ code: 'PUBLISHER_APPROVAL_REQUIRED' });
    try {
      await this.publisherTrust().addKey(id, body.key);
      await this.audit?.logInfo(AuditAction.BROWSER_PLUGIN_PUBLISHER_KEY_UPDATED, { metadata: { publisherId: id, keyId: body.key.id, status: 'active' } });
      return this.publishers();
    } catch (error) { return this.mapError(error); }
  }
  async updatePublisherKey(id: string, keyId: string, body: { status?: 'deprecated' | 'revoked'; confirmed?: boolean }) {
    if (body?.confirmed !== true || (body.status !== 'deprecated' && body.status !== 'revoked'))
      throw new BadRequestException({ code: 'PUBLISHER_APPROVAL_REQUIRED' });
    try {
      await this.publisherTrust().setKeyStatus(id, keyId, body.status);
      await this.audit?.logInfo(AuditAction.BROWSER_PLUGIN_PUBLISHER_KEY_UPDATED, { metadata: { publisherId: id, keyId, status: body.status } });
      return this.publishers();
    } catch (error) { return this.mapError(error); }
  }
  async revokePublisher(id: string, confirmed: boolean) {
    if (confirmed !== true) throw new BadRequestException({ code: 'PUBLISHER_APPROVAL_REQUIRED' });
    try {
      await this.publisherTrust().revoke(id);
      await this.audit?.logInfo(AuditAction.BROWSER_PLUGIN_PUBLISHER_REVOKED, { metadata: { publisherId: id } });
      return this.publishers();
    }
    catch (error) { return this.mapError(error); }
  }
  catalog() { return this.jobs.catalogReleases(); }

  async installFile(location: string | undefined, idempotencyKey?: string) {
    this.assertEnabled();
    if (!location) throw new BadRequestException({ code: 'BUNDLE_REQUIRED' });
    try {
      const job = await this.jobs.enqueueSignedFile(location, idempotencyKey);
      try {
        await this.audit?.logInfo(AuditAction.BROWSER_PLUGIN_INSTALL_REQUESTED, {
          metadata: { jobId: job.id, providerId: job.package.providerId, version: job.package.version,
            sha256: job.package.artifactSha256, source: 'v3-file' },
        });
      } catch {
        // The journal already owns the ZIP; do not report a failed intake after commit.
        this.verificationLogger.warn('Browser installation intake audit failed', { jobId: job.id, reasonCode: 'INSTALL_AUDIT_FAILED' });
      }
      return this.jobView(job);
    } catch (error) { return this.mapError(error); }
  }

  async installCatalog(catalogId: string | undefined, idempotencyKey?: string) {
    this.assertEnabled();
    if (typeof catalogId !== 'string') throw new BadRequestException({ code: 'CATALOG_ID_REQUIRED' });
    try {
      const job = await this.jobs.enqueueApprovedCatalog(catalogId, idempotencyKey);
      await this.audit?.logInfo(AuditAction.BROWSER_PLUGIN_INSTALL_REQUESTED, {
        metadata: { jobId: job.id, providerId: job.package.providerId, version: job.package.version,
          sha256: job.package.artifactSha256, source: 'catalog' },
      });
      return this.jobView(job);
    } catch (error) { return this.mapError(error); }
  }

  private jobView(job: BrowserInstallJob | null) {
    if (!job) throw new NotFoundException({ code: 'JOB_NOT_FOUND' });
    return { id: job.id, package: job.package, state: job.state,
      revision: job.revision, progressPercent: job.progressPercent, createdAt: job.createdAt,
      updatedAt: job.updatedAt, ...(job.download ? { download: job.download } : {}), ...(job.failureCode ? { failureCode: job.failureCode } : {}),
      terminal: isTerminalBrowserInstallState(job.state),
      artifactPublished: job.artifactPublished ?? (job.state === 'complete' ? true :
        job.state === 'recovery-required' || job.state === 'publishing' ? null : false),
      ...(job.readiness ? { readiness: job.readiness } : {}),
      // Historical complete means bytes only, never readiness.
      activationReady: false as const,
      compatibilityNotice: 'INSTALLATION_DOES_NOT_AUTHORIZE_ACTIVATION' };
  }
  async status(jobId: string) {
    try { return this.jobView(await this.jobs.getJob(jobId)); }
    catch (error) { if (error instanceof NotFoundException) throw error; return this.mapError(error); }
  }
  async cancel(jobId: string) {
    try {
      const job = await this.jobs.requestCancellation(jobId);
      await this.audit?.logInfo(AuditAction.BROWSER_PLUGIN_INSTALL_CANCELLED, { metadata: { jobId: job.id } });
      return this.jobView(job);
    } catch (error) { return this.mapError(error); }
  }
  private recordView(record: BrowserPackageRecord | null) {
    if (!record) throw new NotFoundException();
    return { providerId: record.reference.providerId, version: record.reference.version,
      artifactSha256: record.reference.artifactSha256, runtimeKind: record.runtimeKind,
      profileKind: record.profileKind, state: record.state, revision: record.revision,
      createdAt: record.createdAt, updatedAt: record.updatedAt,
      ...(record.failureCode ? { failureCode: record.failureCode } : {}),
      featureWarnings: ['FEATURE_SUPPORT_NOT_REQUIRED_FOR_INSTALLATION'],
      activationSupportedInI1: false };
  }
  /** Current static V3 assessment, pinned to the requested digest. No job,
   * activation transaction, profile or receipt is changed by this operation. */
  async recheckV3(providerId: string, version: string, artifactSha256: unknown) {
    this.assertValidIdentity(providerId, version);
    if (typeof artifactSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(artifactSha256))
      throw new BadRequestException({ code: 'ARTIFACT_SHA256_REQUIRED' });
    if (!this.artifactPreflight) throw new ServiceUnavailableException({ code: 'V2_PREFLIGHT_NOT_CONFIGURED' });
    const before = await this.packages.get(providerId, version);
    if (!before) throw new NotFoundException({ code: 'PACKAGE_NOT_FOUND' });
    if (before.reference.artifactSha256 !== artifactSha256 ||
        !['installed', 'available', 'compatible'].includes(before.state))
      throw new ConflictException({ code: 'PACKAGE_REFERENCE_MISMATCH' });
    const revision = before.revision;
    const reference = Object.freeze({ ...before.reference });
    let assessment: Awaited<ReturnType<BrowserInstallReadinessChecks['recheck']>>;
    try {
      assessment = await new BrowserInstallReadinessChecks(this.artifactPreflight).recheck(reference);
    } catch (error) { return this.mapError(error); }
    const after = await this.packages.get(providerId, version);
    if (!after || after.revision !== revision || after.reference.artifactSha256 !== artifactSha256 ||
        after.state !== before.state)
      throw new ConflictException({ code: 'PACKAGE_CHANGED_DURING_RECHECK' });
    return { providerId, version, artifactSha256, revision, state: 'blocked' as const,
      packageState: after.state, checkedAt: assessment.receipt.testedAt,
      readiness: assessment.readiness, activationEligible: false as const, noSessionsChanged: true as const };
  }

  /** I2: independently re-verify the exact pinned installed version; never activate or launch. */
  async preflight(providerId: string, version: string, prepare = false) {
    if (prepare) this.assertEnabled();
    if (!this.artifactPreflight) throw new ServiceUnavailableException({ code: 'V2_PREFLIGHT_NOT_CONFIGURED' });
    try {
      assertPackageIdentity(providerId, version);
      const record = await this.packages.get(providerId, version);
      if (!record) throw new NotFoundException({ code: 'PACKAGE_NOT_FOUND' });
      const receipt = prepare
        ? await this.artifactPreflight.prepare(record.reference)
        : await this.artifactPreflight.inspect(record.reference);
      new BrowserDependencyReceiptRepository(this.artifactPreflight.paths).write(receipt);
      if (prepare) await this.audit?.logInfo(AuditAction.BROWSER_PLUGIN_DEPENDENCY_PREPARED, {
        metadata: { providerId, version, artifactSha256: receipt.reference.artifactSha256,
          runnableOnHost: receipt.runnableOnHost, findingCodes: receipt.findings.map(item => item.code) },
      });
      // No filesystem paths, container commands, private session identities or publisher keys in the API.
      return { providerId, version, artifactSha256: receipt.reference.artifactSha256,
        runtimeKind: receipt.runtimeKind, manifestSchemaVersion: receipt.manifestSchemaVersion, runnableOnHost: receipt.runnableOnHost,
        host: receipt.host, checkedAt: receipt.testedAt, findings: receipt.findings,
        state: record.state, featurePolicy: 'OPTIONAL_BROWSER_FEATURES_WARN_ONLY',
        productionActivationEnabled: false };
    } catch (error) {
      if (error instanceof NotFoundException) throw error;
      return this.mapError(error);
    }
  }

  async lifecycle(providerId: string, version: string, artifactSha256: string | undefined,
    operation: 'disable' | 'enable' | 'remove' | 'cleanup') {
    if (!this.switchGate) throw new ServiceUnavailableException({ code: 'PACKAGE_LIFECYCLE_NOT_CONFIGURED' });
    if (typeof artifactSha256 !== 'string') throw new BadRequestException({ code: 'ARTIFACT_SHA256_REQUIRED' });
    try {
      const result = await new BrowserPackageLifecycle(this.packages, this.jobs, this.switchGate, this.artifactPreflight).execute({
        origin: 'installed-package', providerId, version, artifactSha256,
      }, operation);
      await this.audit?.logInfo(operation === 'disable' ? AuditAction.BROWSER_PLUGIN_DISABLED :
        operation === 'enable' ? AuditAction.BROWSER_PLUGIN_ENABLED :
        operation === 'remove' ? AuditAction.BROWSER_PLUGIN_REMOVAL_REQUESTED : AuditAction.BROWSER_PLUGIN_STAGING_CLEANED,
        { metadata: { providerId, version, artifactSha256, state: result.record.state, stagingRemoved: result.stagingRemoved } });
      return { ...this.recordView(result.record), stagingRemoved: result.stagingRemoved,
        physicalRemovalPending: result.record.state === 'removal-pending',
        physicalRemovalEnabled: false, profilesPreserved: true };
    } catch (error) {
      if (error instanceof ConflictException || error instanceof ServiceUnavailableException) throw error;
      return this.mapError(error);
    }
  }

  async versions(providerId: string) {
    try {
      assertPackageIdentity(providerId, '0.0.0');
      const records = await this.packages.listVersions(providerId);
      return records.map(item => this.recordView(item));
    } catch (error) { return this.mapError(error); }
  }
  async list() {
    try {
      const root = this.jobs.repository.directory;
      // Use the shared package-root derivation; do not enumerate arbitrary caller-supplied paths.
      const metadata = path.join(path.dirname(root), 'records');
      const parents = fs.existsSync(metadata) ? fs.readdirSync(metadata, { withFileTypes: true }) : [];
      if (parents.length > 256) throw new BrowserPackageInstallError('TOO_MANY_PACKAGES');
      const result = [];
      for (const provider of parents) {
        if (!provider.isDirectory() || provider.isSymbolicLink()) continue;
        assertPackageIdentity(provider.name, '0.0.0');
        for (const record of await this.packages.listVersions(provider.name)) result.push(this.recordView(record));
      }
      return result;
    } catch (error) { return this.mapError(error); }
  }
}
