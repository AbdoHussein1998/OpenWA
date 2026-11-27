import type { BrowserRegistrySnapshot } from '../browser.manager';
import { v3CurrentProductionBlockers } from '../compatibility/browser-v3-admission-policy';
import { BrowserDependencyReceiptRepository, BrowserInstalledArtifactService } from '../dependencies/browser-installed-artifact.service';
import { BrowserDependencyError, type InstalledArtifactReceipt } from '../dependencies/browser-dependency-contracts';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';
import type { BrowserInstallReadiness } from '../package-store/browser-install-job';
import { BrowserPackageInstallError } from './browser-package-v2.schema';

export type InstallRegistry = { snapshot(): BrowserRegistrySnapshot };

/** Phase 6 performs only signed-file and static host checks. The existing
 * production policy has no certified native sandbox, so native probes MUST NOT
 * run here. The separate native provider must supply real attestation before readiness can advance. */
export class BrowserInstallReadinessChecks {
  constructor(private readonly artifacts: BrowserInstalledArtifactService,
    private readonly registry?: InstallRegistry) {}

  async prepare(reference: InstalledBrowserReference) {
    let receipt;
    try { receipt = await this.artifacts.prepare(reference); }
    catch (error) {
      // A signed helper for the wrong architecture is a compatibility blocker,
      // not permission to skip integrity verification or run that helper.
      if (!(error instanceof BrowserDependencyError) || error.code !== 'ARTIFACT_HELPER_ABI_MISMATCH') throw error;
      receipt = await this.artifacts.inspect(reference);
    }
    if (receipt.manifestSchemaVersion !== 3) throw new BrowserPackageInstallError('LEGACY_PLUGIN_FORMAT_UNSUPPORTED');
    new BrowserDependencyReceiptRepository(this.artifacts.paths).write(receipt);
    return receipt;
  }

  /** Reinstall of identical signed bytes is read-only, including file permissions. */
  async inspectExisting(reference: InstalledBrowserReference) {
    const receipt = await this.artifacts.inspect(reference);
    if (receipt.manifestSchemaVersion !== 3) throw new BrowserPackageInstallError('LEGACY_PLUGIN_FORMAT_UNSUPPORTED');
    return receipt;
  }

  /** Recheck a published artifact without changing its permissions or job history. */
  async recheck(reference: InstalledBrowserReference) {
    const pin = Object.freeze({ ...reference });
    const { receipt, launchContract } = await this.artifacts.inspectNativeV3LaunchInputs(pin);
    if (receipt.manifestSchemaVersion !== 3 || !sameReference(pin, receipt.reference) ||
        launchContract.kind !== 'standard-adapter-v1')
      throw new BrowserPackageInstallError('INSTALL_READINESS_REFERENCE_MISMATCH');
    const blockers = [...new Set([
      ...receipt.findings.filter(item => item.severity === 'blocker').map(item => item.code),
      ...(!receipt.runnableOnHost ? ['HOST_NOT_RUNNABLE'] : []),
      ...v3CurrentProductionBlockers({ platform: process.platform, proxyMode: launchContract.proxyMode,
        durableProfileRoot: process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT, featureWarnings: [] }),
    ])];
    const readiness: BrowserInstallReadiness = { hostRunnable: receipt.runnableOnHost,
      declaredProxyMode: launchContract.proxyMode, verifiedNetworkSupport: 'unknown', nativeProbe: 'not-run', blockers };
    return { receipt, readiness };
  }

  async assess(reference: InstalledBrowserReference, receipt: InstalledArtifactReceipt): Promise<BrowserInstallReadiness> {
    if (receipt.manifestSchemaVersion !== 3 || !sameReference(reference, receipt.reference))
      throw new BrowserPackageInstallError('INSTALL_READINESS_REFERENCE_MISMATCH');
    // Re-read signed inputs together: do not combine stale host observations
    // with a separately resolved launch contract. Keep previous integrity pin.
    const current = await this.recheck(reference);
    if (current.receipt.manifestSha256 !== receipt.manifestSha256 ||
        current.receipt.entrypointSha256 !== receipt.entrypointSha256)
      throw new BrowserPackageInstallError('INSTALL_READINESS_REFERENCE_MISMATCH');
    return current.readiness;
  }

  publish(reference: InstalledBrowserReference, evidence: BrowserInstallReadiness): BrowserInstallReadiness {
    if (!this.registry) return { ...evidence, blockers: [...evidence.blockers, 'INSTALL_REGISTRY_NOT_CONFIGURED'] };
    try {
      const snapshot = this.registry.snapshot();
      const entry = snapshot.resolveReference(reference);
      if (!['installed', 'available', 'compatible'].includes(entry.packageState ?? ''))
        throw new Error('PACKAGE_NOT_AVAILABLE');
      return { ...evidence, registryGeneration: snapshot.generation };
    } catch {
      // Inert bytes remain published. Registry availability is not a reason to
      // delete the artifact or bypass admission. Do not publish a false success.
      return { ...evidence, blockers: [...evidence.blockers, 'INSTALL_REGISTRY_PUBLICATION_BLOCKED'] };
    }
  }
}

function sameReference(a: InstalledBrowserReference, b: InstalledBrowserReference): boolean {
  return a.origin === 'installed-package' && b.origin === a.origin &&
    a.providerId === b.providerId && a.version === b.version && a.artifactSha256 === b.artifactSha256;
}
