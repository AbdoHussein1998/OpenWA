import { createHash, randomUUID } from 'node:crypto';
import type { BrowserProviderDescriptor } from '../contracts/browser-provider-descriptor';
import type { BrowserCompatibilityCheck, BrowserCompatibilityCheckId } from '../contracts/browser-compatibility-result';
import type { BrowserPackageRecord, InstalledBrowserReference } from '../package-store/browser-package-metadata';
import type { BrowserPackageStore } from '../package-store/browser-package-store';
import type { InstalledArtifactReceipt } from '../dependencies/browser-dependency-contracts';
import { BrowserInstalledArtifactService } from '../dependencies/browser-installed-artifact.service';
import { BrowserManagedCdpProbeHarness, type IsolatedCdpProbeLease } from '../runtime/browser-managed-cdp-probe-harness';
import { ALL_BROWSER_CHECKS, BROWSER_SECURITY_CHECKS, BROWSER_CDP_SECURITY_CHECKS,
  BROWSER_FEATURE_CHECKS, BrowserCompatibilityPolicy,
  type BrowserTrustedCompatibilityReport, type BrowserCompatibilityAssessment } from './browser-compatibility-policy';
import { BrowserTrustedCompatibilityReportStore } from './browser-trusted-report-store';
import { BrowserCdpCapabilityProbe } from './browser-cdp-capability-probe';
import type { BrowserVerificationLeaseProvider } from './browser-verification-lease';

export const BROWSER_COMPATIBILITY_VERIFIER_VERSION = 'openwa-i4-probe-v2';
const SAFE_VERSION = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/;
const SAFE_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
const SUPPORTED_RUN = new Set(['installed', 'available', 'compatible']);

/** Build-specific, package-independent environment revision. Never accept 'unknown' as a trusted version. */
export interface BrowserVerifierEnvironment {
  readonly applicationBuild: string;
  readonly whatsappWebJsVersion: string;
  readonly puppeteerVersion: string;
  readonly probePlanRevision: string;
}
export function browserVerifierFingerprint(environment: BrowserVerifierEnvironment): string {
  for (const value of Object.values(environment))
    if (typeof value !== 'string' || !SAFE_VERSION.test(value) || value.toLowerCase() === 'unknown')
      throw new Error('I4 requires actual pinned app, Puppeteer and whatsapp-web.js versions');
  return createHash('sha256').update(JSON.stringify({
    applicationBuild: environment.applicationBuild,
    whatsappWebJsVersion: environment.whatsappWebJsVersion,
    puppeteerVersion: environment.puppeteerVersion,
    probePlanRevision: environment.probePlanRevision,
    verifierVersion: BROWSER_COMPATIBILITY_VERIFIER_VERSION,
    nodeMajor: process.versions.node.split('.')[0], platform: process.platform, arch: process.arch,
  })).digest('hex');
}
export interface BrowserI4VerificationOutcome {
  readonly testRunId: string;
  readonly reference: InstalledBrowserReference;
  readonly activationEligible: boolean;
  readonly checks: readonly BrowserCompatibilityCheck[];
  readonly assessment: BrowserCompatibilityAssessment | null;
  readonly reportSha256: string;
  readonly updatedPackageState: BrowserPackageRecord['state'];
}

/**
 * Internal only; never wire to plugin manifests or non-admin endpoints.
 * I3 creates and destroys an owned isolated runtime. This runner neither
 * modifies production WhatsApp sessions nor releases the caller's lease.
 */
export class BrowserCompatibilityRunner {
  readonly runtimeFingerprint: string;
  private readonly policy: BrowserCompatibilityPolicy;
  constructor(
    private readonly packages: BrowserPackageStore,
    private readonly artifacts: BrowserInstalledArtifactService,
    private readonly harness: BrowserManagedCdpProbeHarness,
    private readonly reports: BrowserTrustedCompatibilityReportStore,
    private readonly verificationLeases: BrowserVerificationLeaseProvider,
    private readonly environment: BrowserVerifierEnvironment,
    private readonly capabilities: Pick<BrowserCdpCapabilityProbe, 'check'> = new BrowserCdpCapabilityProbe(),
    private readonly clock: () => number = Date.now,
  ) {
    this.runtimeFingerprint = browserVerifierFingerprint(environment);
    if (this.reports.runtimeFingerprint !== this.runtimeFingerprint)
      throw new Error('I4 trusted store fingerprint must match the current verifier environment');
    this.policy = new BrowserCompatibilityPolicy({ currentWhatsAppWebJsVersion: environment.whatsappWebJsVersion,
      acceptedVerifiers: [BROWSER_COMPATIBILITY_VERIFIER_VERSION], expectedRuntimeFingerprint: this.runtimeFingerprint, now: clock });
  }

  async verify(options: {
    readonly reference: InstalledBrowserReference;
    readonly descriptor: BrowserProviderDescriptor;
    readonly lease: IsolatedCdpProbeLease;
  }): Promise<BrowserI4VerificationOutcome> {
    const { descriptor, lease } = options;
    const reference = Object.freeze({ ...options.reference });
    const record = await this.packages.get(reference.providerId, reference.version);
    if (!record || !SUPPORTED_RUN.has(record.state) || !record.installDirectory ||
        record.reference.artifactSha256 !== reference.artifactSha256 ||
        reference.origin !== 'installed-package' || descriptor.reference.origin !== 'installed-package' ||
        descriptor.reference.providerId !== reference.providerId || descriptor.reference.version !== reference.version ||
        descriptor.reference.artifactSha256 !== reference.artifactSha256 ||
        descriptor.runtimeKind !== record.runtimeKind || descriptor.profileKind !== record.profileKind)
      throw new Error('I4_PROVIDER_IDENTITY_OR_STATE_INVALID');
    // Linux managed-CDP I3 test boundary only. OCI and direct native verification need separate attested probes.
    if (record.runtimeKind !== 'managed-cdp') throw new Error('I4_RUNTIME_VERIFIER_UNAVAILABLE');
    if (typeof lease.assertCurrent !== 'function' || !lease.ownerToken || !lease.sessionId || !lease.profileIdentity)
      throw new Error('I4_LEASE_REQUIRED');
    const testRunId = randomUUID();
    const verificationLease = await this.verificationLeases.acquire(reference, testRunId);
    let uncertainProcess = false;
    try {
    await verificationLease.assertCurrent();
    const checks = new Map<BrowserCompatibilityCheckId, BrowserCompatibilityCheck>();
    const put = (id: BrowserCompatibilityCheckId, passed: boolean, code: string): void => {
      checks.set(id, {id, status: passed ? 'passed' : 'failed', ...(!passed ? {reasonCode: code} : {})});
    };
    // No untrusted exception text, browser arguments, endpoint, profile or cookies enter reports.
    let artifactPassed = false;
    let nativeIsolationBlocked = false;
    let formatUncertain = false;
    let initialReceipt: InstalledArtifactReceipt | undefined;
    const receiptMatches = (receipt: InstalledArtifactReceipt) => receipt.reference?.origin === reference.origin &&
      receipt.reference.providerId === reference.providerId && receipt.reference.version === reference.version &&
      receipt.reference.artifactSha256 === reference.artifactSha256 && /^[a-f0-9]{64}$/.test(receipt.entrypointSha256) &&
      /^[a-f0-9]{64}$/.test(receipt.manifestSha256) && receipt.runtimeKind === record.runtimeKind;
    try {
      await lease.assertCurrent();
      const receipt = await this.artifacts.inspect(reference);
      nativeIsolationBlocked = receipt.manifestSchemaVersion === 3;
      formatUncertain = receipt.manifestSchemaVersion !== 2 && !nativeIsolationBlocked;
      initialReceipt = { ...receipt };
      artifactPassed = receipt.runnableOnHost && !!receipt.entrypointPath && !!receipt.entrypointSha256 && !!receipt.manifestSha256 &&
        receiptMatches(receipt);
      put('executable-present', !!receipt.entrypointPath, 'EXECUTABLE_NOT_FOUND');
      put('binary-integrity', artifactPassed, 'ARTIFACT_INTEGRITY_OR_HOST_FAILED');
    } catch {
      put('executable-present', false, 'ARTIFACT_VERIFICATION_FAILED');
      put('binary-integrity', false, 'ARTIFACT_VERIFICATION_FAILED');
    }
    if (artifactPassed && !nativeIsolationBlocked && !formatUncertain) {
      let session: Awaited<ReturnType<BrowserManagedCdpProbeHarness['launchForIsolatedTest']>> | undefined;
      try {
        await lease.assertCurrent();
        session = await this.harness.launchForIsolatedTest({descriptor, reference, lease});
        const protocol = session.report;
        put('runtime-launch', true, 'RUNTIME_LAUNCH_FAILED');
        put('runtime-health', !!session.identity.browser?.birthId, 'RUNTIME_OWNERSHIP_UNVERIFIED');
        put('cdp-transport', !!protocol.browserVersion && protocol.browserVersion !== 'unknown', 'CDP_TRANSPORT_INVALID');
        put('cdp-target-control', !!protocol.targetCreated && !!protocol.pageEvaluation &&
          !!protocol.navigation && !!protocol.targetClosed, 'CDP_TARGET_CONTROL_FAILED');
        let ownershipCheckFailed = false;
        const assertOwned = async () => {
          try { await session!.assertCdpOwned(); }
          catch (error) { ownershipCheckFailed = true; throw error; }
        };
        await assertOwned();
        try {
          const actual = await this.capabilities.check(session.connection.browserWSEndpoint, assertOwned);
          for (const value of actual) {
            if (!['dom-and-web-apis', 'navigation', 'websocket-network', 'service-worker', 'indexeddb-indexes', 'indexeddb-transactions', 'storage-local-access'].includes(value.id) ||
                !['passed', 'failed', 'unsupported', 'not-tested'].includes(value.status) ||
                (value.reasonCode !== undefined && !SAFE_CODE.test(value.reasonCode))) continue;
            if (!checks.has(value.id)) checks.set(value.id, {id: value.id, status: value.status,
              ...(value.reasonCode ? {reasonCode: value.reasonCode} : {})});
          }
        } catch { /* Optional capability failures are reported as not-tested warnings. */ }
        if (ownershipCheckFailed) throw new Error('CDP_OWNERSHIP_LOST_DURING_PROBE');
        await assertOwned();
      } catch {
        uncertainProcess = true;
        if (!checks.has('runtime-launch')) put('runtime-launch', false, 'RUNTIME_LAUNCH_OR_OWNERSHIP_FAILED');
        if (!checks.has('runtime-health')) put('runtime-health', false, 'RUNTIME_HEALTH_UNVERIFIED');
        put('cdp-transport', false, 'CDP_TRANSPORT_UNVERIFIED');
        if (!checks.has('cdp-target-control')) put('cdp-target-control', false, 'CDP_TARGET_UNVERIFIED');
      } finally {
        if (session) {
          try {
            await session.stopAndVerify();
            put('runtime-safe-shutdown', true, 'RUNTIME_STOP_UNVERIFIED');
          } catch { uncertainProcess = true; put('runtime-safe-shutdown', false, 'RUNTIME_STOP_UNVERIFIED'); }
        } else put('runtime-safe-shutdown', false, 'RUNTIME_STOP_UNVERIFIED');
      }
    } else {
      put('runtime-launch', false, nativeIsolationBlocked ? 'V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED' : formatUncertain ? 'RUNTIME_LAUNCH_CONTRACT_UNCERTAIN' : 'RUNTIME_NOT_STARTED');
      put('runtime-health', false, 'RUNTIME_NOT_STARTED');
      put('cdp-transport', false, 'CDP_NOT_STARTED');
      put('cdp-target-control', false, 'CDP_NOT_STARTED');
      put('runtime-safe-shutdown', false, 'RUNTIME_NOT_STARTED');
    }
    // A binary changed while the browser was running must never be certified.
    try {
      const again = await this.artifacts.inspect(reference);
      if (!initialReceipt || !again.runnableOnHost || !receiptMatches(again) ||
          again.entrypointSha256 !== initialReceipt.entrypointSha256 || again.manifestSha256 !== initialReceipt.manifestSha256 ||
          again.manifestSchemaVersion !== initialReceipt.manifestSchemaVersion || again.entrypointPath !== initialReceipt.entrypointPath)
        put('binary-integrity', false, 'ARTIFACT_CHANGED_AFTER_PROBE');
    } catch { put('binary-integrity', false, 'ARTIFACT_CHANGED_AFTER_PROBE'); }
    // No I4 claim of IndexedDB durability without a real close/relaunch of the SAME profile.
    // No claim of WhatsApp auth/READY without controlled staging credentials and installed dependencies.
    for (const id of ALL_BROWSER_CHECKS) {
      if (!checks.has(id)) checks.set(id, {id, status: 'not-tested',
        reasonCode: id.startsWith('whatsapp-') ? 'STAGING_WHATSAPP_NOT_TESTED' :
          id === 'indexeddb-persistence' ? 'INDEXEDDB_RESTART_NOT_TESTED' : 'CAPABILITY_NOT_TESTED'});
    }
    const security = [...BROWSER_SECURITY_CHECKS, ...BROWSER_CDP_SECURITY_CHECKS];
    const runnable = security.every(id => checks.get(id)?.status === 'passed');
    const hasFeatureWarning = BROWSER_FEATURE_CHECKS.some(id => checks.get(id)?.status !== 'passed') || record.profileKind === 'ephemeral';
    const orderedChecks = ALL_BROWSER_CHECKS.map(id => checks.get(id)!);
    const now = new Date(this.clock()).toISOString();
    const trusted: BrowserTrustedCompatibilityReport = {
      artifactSha256: reference.artifactSha256, runtimeKind: record.runtimeKind, profileKind: record.profileKind,
      runtimeFingerprint: this.runtimeFingerprint,
      result: { reference, verifierVersion: BROWSER_COMPATIBILITY_VERIFIER_VERSION, whatsappWebJsVersion: this.environment.whatsappWebJsVersion,
        checkedAt: now, checks: orderedChecks,
        readiness: !runnable ? 'blocked' : hasFeatureWarning ? 'candidate' : 'verified' },
    };
    await verificationLease.assertCurrent();
    const reportSha256 = await this.reports.writeVerifiedReport(record, trusted, testRunId);
    // Fail closed on unexpected concurrent deletion/version replacement or unsafe state change.
    const latest = await this.packages.get(reference.providerId, reference.version);
    if (!latest || !SUPPORTED_RUN.has(latest.state) || latest.reference.artifactSha256 !== reference.artifactSha256 ||
        latest.installDirectory !== record.installDirectory) throw new Error('I4_PACKAGE_CHANGED_DURING_VERIFICATION');
    let updated = latest;
    if (runnable && updated.state === 'installed')
      updated = await this.packages.markAvailable(reference, testRunId);
    if (updated.state === 'available' || updated.state === 'compatible') {
      updated = await this.packages.reassessCompatibility(reference, testRunId, runnable ? {
        verifierVersion: BROWSER_COMPATIBILITY_VERIFIER_VERSION, checkedAt: now, reportSha256,
      } : null);
    }
    let assessment: BrowserCompatibilityAssessment | null = null;
    if (runnable && updated.state === 'compatible') {
      const attested = await this.reports.readVerifiedReport(updated);
      assessment = this.policy.assess(updated, attested);
    }
    return { testRunId, reference, activationEligible: assessment !== null,
      checks: orderedChecks, assessment, reportSha256, updatedPackageState: updated.state };
    } finally {
      // If a launched process might still exist, retain the non-stealable
      // verification lease for manual recovery. Never start another probe
      // against an uncertain process group automatically.
      if (!uncertainProcess) await verificationLease.release();
    }
  }
}
