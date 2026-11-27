import { DIRECT_NETWORK, assertDirectOnlyNetwork, NetworkConfigurationError } from '../../network/effective-network-config';
import type { BrowserRuntimeProvider, BrowserLaunchRequest, BrowserRuntimePreparation } from '../contracts/browser-runtime-provider';
import type { BrowserProviderDescriptor } from '../contracts/browser-provider-descriptor';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';
import { BrowserIsolatedVolumeAllocator } from './browser-isolated-volume-allocator';
import { BrowserManagedCdpWhatsAppHandoff, ManagedCdpHandoffError } from './browser-managed-cdp-whatsapp-handoff';

/** The trusted host, not any manifest, supplies this ownership proof. */
export type ManagedCdpLeaseVerifier = (sessionId: string, ownerToken: string) => Promise<void>;

/**
 * Version-pinned, data-only managed CDP provider for the existing P1 interface.
 * This provider is NOT registered in BrowserManager until versioned activation
 * and rollback are integrated. The installed package supplies no JS here.
 */
export class BrowserInstalledManagedCdpProvider implements BrowserRuntimeProvider {
  constructor(
    readonly descriptor: BrowserProviderDescriptor,
    private readonly bridge: BrowserManagedCdpWhatsAppHandoff,
    private readonly volumes: BrowserIsolatedVolumeAllocator,
    private readonly verifyLease: ManagedCdpLeaseVerifier,
  ) {
    if (descriptor.reference.origin !== 'installed-package' || descriptor.runtimeKind !== 'managed-cdp' ||
        descriptor.profileKind !== 'isolated-volume') throw new ManagedCdpHandoffError('PROVIDER_UNSUPPORTED');
  }

  async prepare(request: BrowserLaunchRequest): Promise<BrowserRuntimePreparation> {
    if (request.proxy) throw new NetworkConfigurationError('PROXY_ROUTING_UNSUPPORTED');
    assertDirectOnlyNetwork(request.network ?? DIRECT_NETWORK);
    const pinned = this.descriptor.reference as InstalledBrowserReference;
    if (!request || !request.ownerToken || !request.sessionId ||
        request.reference.origin !== 'installed-package' ||
        request.reference.providerId !== pinned.providerId ||
        request.reference.version !== pinned.version ||
        request.reference.artifactSha256 !== pinned.artifactSha256 ||
        request.profile.reference.origin !== 'installed-package' ||
        request.profile.reference.providerId !== pinned.providerId ||
        request.profile.reference.version !== pinned.version ||
        request.profile.reference.artifactSha256 !== pinned.artifactSha256 ||
        request.profile.sessionId !== request.sessionId ||
        request.profile.strategyKind !== 'isolated-volume' ||
        request.profile.persistent !== true ||
        request.profile.storagePath !== this.volumes.allocate(request.sessionId, pinned).storagePath) {
      throw new ManagedCdpHandoffError('PROVIDER_PIN_MISMATCH');
    }
    const lease = {
      sessionId: request.sessionId, ownerToken: request.ownerToken,
      profileIdentity: request.profile.storagePath!,
      assertCurrent: () => this.verifyLease(request.sessionId, request.ownerToken),
    };
    const opened = await this.bridge.open({ descriptor: this.descriptor, reference: pinned, lease, ...(request.network ? { network: request.network } : {}) });
    const stopAndVerify = () => opened.stopAndVerify();
    return Object.freeze({ kind: 'managed-cdp' as const,
      handle: Object.freeze({
        reference: pinned, runtimeKind: 'managed-cdp' as const,
        connection: Object.freeze({ mode: 'cdp' as const, browserWSEndpoint: opened.puppeteer.browserWSEndpoint }),
        ownership: Object.freeze({ sessionId: request.sessionId, ownerToken: request.ownerToken,
          browserPid: opened.browserPid }),
        isAlive: () => opened.isAlive(),
        stop: async (_reason: string) => stopAndVerify(),
        dispose: () => stopAndVerify(),
        stopAndVerify,
      }),
    });
  }
}
