import * as path from 'node:path';
import { BrowserDependencyError, type InstalledArtifactReceipt } from '../dependencies/browser-dependency-contracts';
import { BrowserInstalledArtifactService } from '../dependencies/browser-installed-artifact.service';
import type { BrowserProviderDescriptor } from '../contracts/browser-provider-descriptor';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';
import type { BrowserPackageStore } from '../package-store/browser-package-store';
import type { BrowserInstalledProfileLeaseManager } from './browser-installed-profile-lease';

/**
 * I3 internal runtime factory. It intentionally has NO NestJS provider binding,
 * production selector integration, or activation override. I5 can adopt this
 * boundary only after an I4 trusted runtime/security report has been enforced.
 */
export class BrowserRuntimeFactory {
  constructor(
    private readonly artifacts: BrowserInstalledArtifactService,
    private readonly packages: BrowserPackageStore,
  ) {}

  /** The caller pins a provider descriptor from ONE immutable registry snapshot. */
  async resolveNativeCdpForProbe(
    descriptor: BrowserProviderDescriptor,
    reference: InstalledBrowserReference,
  ): Promise<Readonly<{
    reference: InstalledBrowserReference;
    executablePath: string;
    profileKind: 'isolated-volume' | 'ephemeral';
    receipt: InstalledArtifactReceipt;
    launchContract?: { readonly kind: 'legacy-chromium-v2' } |
      { readonly kind: 'standard-adapter-v1'; readonly proxyMode: 'none' | 'host-private-channel-v1' };
  }>> {
    // Capture exact identity and strategy before the first async boundary.
    reference = Object.freeze({ ...reference });
    const declared = descriptor.reference;
    const profileKind = descriptor.profileKind;
    const runtimeKind = descriptor.runtimeKind;
    if (reference.origin !== 'installed-package' || declared.origin !== 'installed-package' ||
        declared.providerId !== reference.providerId || declared.version !== reference.version ||
        declared.artifactSha256 !== reference.artifactSha256 ||
        runtimeKind !== 'managed-cdp' ||
        !['isolated-volume', 'ephemeral'].includes(profileKind)) {
      throw new BrowserDependencyError('RUNTIME_PROVIDER_PIN_MISMATCH');
    }
    // Re-read and re-hash the exact signed artifact on EVERY invocation.
    // Never take an executable path from a saved receipt or vendor runtime handle.
    const receipt = await this.artifacts.inspect(reference);
    if (!receipt.runnableOnHost || !receipt.entrypointPath ||
        receipt.runtimeKind !== runtimeKind || !path.isAbsolute(receipt.entrypointPath) ||
        !/^[a-f0-9]{64}$/.test(receipt.entrypointSha256) ||
        !/^[a-f0-9]{64}$/.test(receipt.manifestSha256)) {
      throw new BrowserDependencyError('RUNTIME_ARTIFACT_NOT_RUNNABLE');
    }
    if (receipt.reference?.origin !== reference.origin || receipt.reference.providerId !== reference.providerId ||
        receipt.reference.version !== reference.version || receipt.reference.artifactSha256 !== reference.artifactSha256)
      throw new BrowserDependencyError('RUNTIME_PROVIDER_PIN_MISMATCH');
    const record = await this.packages.get(reference.providerId, reference.version);
    if (!record || record.reference.artifactSha256 !== reference.artifactSha256 ||
        record.profileKind !== profileKind ||
        !['installed', 'available', 'compatible'].includes(record.state) ||
        record.runtimeKind !== 'managed-cdp') {
      throw new BrowserDependencyError('RUNTIME_PROVIDER_PIN_MISMATCH');
    }
    if (receipt.manifestSchemaVersion === 3)
      throw new BrowserDependencyError('V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED');
    const launchContract = typeof this.artifacts.getLaunchContract === 'function'
      ? await this.artifacts.getLaunchContract(reference) : undefined;
    // A process group is not containment. All real V3 launch callers (including
    // staging and internal verification) must pass this boundary before spawn.
    // Do not convert a V3 receipt into the legacy launch strategy.
    if (launchContract?.kind === 'standard-adapter-v1')
      throw new BrowserDependencyError('V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED');
    if (receipt.manifestSchemaVersion !== 2 || launchContract?.kind !== 'legacy-chromium-v2')
      throw new BrowserDependencyError('RUNTIME_LAUNCH_CONTRACT_UNCERTAIN');
    return Object.freeze({
      reference,
      executablePath: receipt.entrypointPath,
      profileKind: profileKind as 'isolated-volume' | 'ephemeral',
      receipt,
      launchContract,
    });
  }

  /** Reserve a local, non-executing V3 attempt for the future native supervisor.
   * Never use this return value as certification or pass it to the V2 launcher.
   * The caller must subsequently use a trusted native launch and verify exit
   * before releasing the lease. Failure after the durable marker fences it. */
  async reserveNativeV3Attempt(descriptor: BrowserProviderDescriptor,
    reference: InstalledBrowserReference, sessionId: string,
    leases: BrowserInstalledProfileLeaseManager) {
    const pin = Object.freeze({ ...reference });
    const declared = descriptor.reference;
    if (process.platform !== 'linux' || process.env.BROWSER_PACKAGE_CLUSTER_MODE === 'true')
      throw new BrowserDependencyError('V3_NATIVE_ATTEMPT_PLATFORM_UNSUPPORTED');
    if (pin.origin !== 'installed-package' || declared.origin !== 'installed-package' ||
        declared.providerId !== pin.providerId || declared.version !== pin.version ||
        declared.artifactSha256 !== pin.artifactSha256 || descriptor.runtimeKind !== 'managed-cdp' ||
        descriptor.profileKind !== 'isolated-volume')
      throw new BrowserDependencyError('RUNTIME_PROVIDER_PIN_MISMATCH');
    // Reuse the existing profile namespace and exclusive lock; no profile copy.
    const lease = await leases.acquire(sessionId, pin);
    try {
      const evidence = await this.artifacts.inspectNativeV3LaunchInputs(pin);
      const { receipt, profileKind, launchContract } = evidence;
      const record = await this.packages.get(pin.providerId, pin.version);
      if (receipt.manifestSchemaVersion !== 3 || receipt.runtimeKind !== 'managed-cdp' ||
          receipt.reference.origin !== pin.origin || receipt.reference.providerId !== pin.providerId ||
          receipt.reference.version !== pin.version || receipt.reference.artifactSha256 !== pin.artifactSha256 ||
          profileKind !== 'isolated-volume' || launchContract.kind !== 'standard-adapter-v1' ||
          !record || record.reference.origin !== pin.origin || record.reference.providerId !== pin.providerId ||
          record.reference.version !== pin.version || record.reference.artifactSha256 !== pin.artifactSha256 ||
          record.profileKind !== profileKind || record.runtimeKind !== 'managed-cdp' ||
          !['installed', 'available', 'compatible'].includes(record.state) ||
          record.manifestSha256 !== receipt.manifestSha256)
        throw new BrowserDependencyError('RUNTIME_PROVIDER_PIN_MISMATCH');
      if (!receipt.runnableOnHost || !receipt.entrypointPath || !path.isAbsolute(receipt.entrypointPath) ||
          receipt.host.os !== process.platform || receipt.host.arch !== process.arch ||
          !/^[a-f0-9]{64}$/.test(receipt.entrypointSha256) || !/^[a-f0-9]{64}$/.test(receipt.manifestSha256))
        throw new BrowserDependencyError('RUNTIME_ARTIFACT_NOT_RUNNABLE');
      const attempt = await lease.markNativeV3LaunchStarting({ manifestSha256: receipt.manifestSha256,
        entrypointSha256: receipt.entrypointSha256, proxyMode: launchContract.proxyMode });
      return Object.freeze({ attempt, lease, executablePath: receipt.entrypointPath,
        executionAuthorized: false as const });
    } catch (error) {
      // Only a definitely unstarted attempt can be released automatically.
      // If journaling had an ambiguous outcome, preserve the original failure
      // and the on-disk fence for administrative reconciliation.
      try { await lease.releaseIfNoLaunch(); } catch { /* retain fence */ }
      throw error;
    }
  }

  /** OCI remains deny-by-default pending a trusted daemon and network relay. */
  resolveContainerCdpForProbe(): never {
    throw new BrowserDependencyError('CONTAINER_CDP_DAEMON_NOT_ATTESTED');
  }
}
