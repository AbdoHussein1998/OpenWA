import * as path from 'node:path';
import { FilesystemBrowserPackageStore } from '../package-store/browser-package-store';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';
import type { BrowserProviderDescriptor, BrowserHostArch } from '../contracts/browser-provider-descriptor';
import { BrowserInstalledArtifactService } from '../dependencies/browser-installed-artifact.service';
import { BrowserRuntimeWorkspace } from '../dependencies/browser-runtime-workspace';
import { v3CurrentProductionBlockers } from '../compatibility/browser-v3-admission-policy';
import { BrowserRuntimeFactory } from './browser-runtime-factory';
import { BrowserManagedCdpProbeHarness } from './browser-managed-cdp-probe-harness';
import { BrowserIsolatedVolumeAllocator, managedBrowserProfileRoot } from './browser-isolated-volume-allocator';
import { BrowserInstalledProfileLeaseManager } from './browser-installed-profile-lease';
import { BrowserManagedCdpWhatsAppHandoff, type ManagedCdpTrustReader } from './browser-managed-cdp-whatsapp-handoff';
import { BrowserOwnedManagedWhatsAppSessionFactory } from './browser-owned-managed-whatsapp-session';
import type { BrowserManagedWhatsAppBinding } from './browser-managed-whatsapp-binding';

/** Shared backend-owned composition. No browser name, manifest-supplied paths,
 * readiness override, or network endpoint enters this boundary. Construction
 * alone never starts a browser or authorizes production use. */
export class BrowserManagedRuntimePlatform {
  readonly root: string;
  readonly artifacts: BrowserInstalledArtifactService;
  readonly launcher: BrowserManagedCdpProbeHarness;

  constructor(readonly packages: FilesystemBrowserPackageStore) {
    this.root = packages.paths.root;
    this.artifacts = new BrowserInstalledArtifactService(packages, { root: this.root });
    this.launcher = new BrowserManagedCdpProbeHarness(
      new BrowserRuntimeFactory(this.artifacts, packages), new BrowserRuntimeWorkspace(this.root));
  }

  /** Preserve the exact historical V2 path. V3/staging must supply an absolute
   * durable root. Do not change namespaces or copy existing profiles. */
  profiles(root: string) {
    if (!root || !path.isAbsolute(root) || root.includes('\0'))
      throw new Error('BROWSER_PROFILE_ROOT_NOT_ABSOLUTE');
    const volumes = new BrowserIsolatedVolumeAllocator(root);
    return Object.freeze({ volumes, leases: new BrowserInstalledProfileLeaseManager(volumes) });
  }

  /** A host description, not vendor-declared capability evidence. */
  descriptor(reference: InstalledBrowserReference): BrowserProviderDescriptor {
    const pin = Object.freeze({ ...reference });
    return Object.freeze({ reference: pin, displayName: pin.providerId,
      runtimeKind: 'managed-cdp', profileKind: 'isolated-volume',
      supportedPlatforms: Object.freeze(process.platform === 'linux' && ['x64', 'arm64', 'arm', 'ia32'].includes(process.arch)
        ? [Object.freeze({ os: 'linux' as const, arch: process.arch as BrowserHostArch })] : []),
      declaredCapabilities: Object.freeze([]),
    });
  }

  /** Startup selects a pinned package after authenticated report checks. Repeat
   * the production policy on every handoff, before and after process creation. */
  async productionBinding(reference: InstalledBrowserReference, readiness: ManagedCdpTrustReader,
    warnings: readonly { code: string }[]): Promise<BrowserManagedWhatsAppBinding> {
    const descriptor = this.descriptor(reference);
    const pin = descriptor.reference as InstalledBrowserReference;
    const explicitRoot = process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT;
    const assertAdmission = async (ref: InstalledBrowserReference, features: readonly { code: string }[]) => {
      if (ref.providerId !== pin.providerId || ref.version !== pin.version || ref.artifactSha256 !== pin.artifactSha256)
        throw new Error('V2_SELECTED_PACKAGE_INVALID');
      if (process.env.BROWSER_V2_ACTIVATION_ENABLED !== 'true') throw new Error('V2_RUNTIME_ACTIVATION_DISABLED');
      if (process.platform !== 'linux' || process.env.BROWSER_PACKAGE_CLUSTER_MODE === 'true')
        throw new Error('V2_RUNTIME_PLATFORM_OR_CLUSTER_UNSUPPORTED');
      const contract = await this.artifacts.getLaunchContract(ref);
      if (contract.kind === 'standard-adapter-v1') {
        const blockers = v3CurrentProductionBlockers({ platform: process.platform, proxyMode: contract.proxyMode,
          durableProfileRoot: explicitRoot, featureWarnings: features });
        if (blockers.length) throw new Error(blockers[0]);
      }
    };
    await assertAdmission(pin, warnings);
    const receipt = await this.artifacts.inspect(pin);
    if (!receipt.runnableOnHost || !receipt.entrypointPath) throw new Error('V2_SELECTED_HOST_NOT_RUNNABLE');
    // Existing V2 installations keep the historical fallback. A V3 package
    // never reaches this fallback because its admission policy requires a root.
    const { volumes, leases } = this.profiles(managedBrowserProfileRoot(explicitRoot));
    const bridge = new BrowserManagedCdpWhatsAppHandoff(this.packages, readiness, this.launcher, volumes, assertAdmission);
    const factory = new BrowserOwnedManagedWhatsAppSessionFactory(leases, bridge);
    return Object.freeze({ reference: pin, descriptor, factory });
  }
}
