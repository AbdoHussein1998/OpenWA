import { DIRECT_NETWORK, assertDirectOnlyNetwork, type EffectiveNetworkConfig } from '../../network/effective-network-config';
import type { BrowserProviderDescriptor } from '../contracts/browser-provider-descriptor';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';
import {
  BrowserManagedCdpWhatsAppHandoff, type ManagedCdpWhatsAppHandoff,
  type ManagedCdpPuppeteerConnectOptions,
} from './browser-managed-cdp-whatsapp-handoff';
import { BrowserManagedCdpClientLeaseGuard, type ManagedCdpClientLifecycle,
  type ManagedCdpCloseOutcome } from './browser-managed-cdp-client-lease-guard';
import { BrowserInstalledProfileLeaseManager } from './browser-installed-profile-lease';

export interface OwnedManagedWhatsAppSession<TClient extends ManagedCdpClientLifecycle> {
  readonly client: TClient;
  readonly connection: ManagedCdpPuppeteerConnectOptions;
  readonly warnings: ManagedCdpWhatsAppHandoff['warnings'];
  readonly browserPid: number;
  initialize(): Promise<void>;
  close(): Promise<ManagedCdpCloseOutcome>;
}

/**
 * I5d trusted composition boundary for a future WwebjsLifecycle CDP branch.
 * The caller provides a single generation's Client constructor. Plugin JS is
 * NEVER evaluated. Only the backend-owned bridge provides the CDP endpoint.
 *
 * A failed native spawn that cannot be positively stopped leaves the durable
 * profile lease intact; an operator must investigate before any retry.
 */
export class BrowserOwnedManagedWhatsAppSessionFactory {
  constructor(
    private readonly leases: BrowserInstalledProfileLeaseManager,
    private readonly bridge: BrowserManagedCdpWhatsAppHandoff,
  ) {}

  async open<TClient extends ManagedCdpClientLifecycle>(options: {
    readonly sessionId: string;
    readonly descriptor: BrowserProviderDescriptor;
    readonly reference: InstalledBrowserReference;
    readonly createClient: (connection: ManagedCdpPuppeteerConnectOptions) => TClient;
    readonly protocolTimeoutMs?: number;
    readonly network?: EffectiveNetworkConfig;
  }): Promise<OwnedManagedWhatsAppSession<TClient>> {
    assertDirectOnlyNetwork(options.network ?? DIRECT_NETWORK);
    const descriptor = options.descriptor;
    const reference = options.reference;
    if (!descriptor || descriptor.reference.origin !== 'installed-package' ||
        descriptor.reference.providerId !== reference.providerId ||
        descriptor.reference.version !== reference.version ||
        descriptor.reference.artifactSha256 !== reference.artifactSha256 ||
        descriptor.runtimeKind !== 'managed-cdp' || descriptor.profileKind !== 'isolated-volume')
      throw new Error('MANAGED_CDP_PROVIDER_PIN_MISMATCH');
    const lease = await this.leases.acquire(options.sessionId, options.reference);
    // BrowserManagedCdpWhatsAppHandoff checks exact package identity, trusted
    // report revision, transport ownership, and the live lease before attach.
    // On an uncertain launch error, the lock remains for manual recovery.
    let handoff: ManagedCdpWhatsAppHandoff;
    try {
      handoff = await this.bridge.open({
        descriptor: options.descriptor, reference: options.reference, lease,
        protocolTimeoutMs: options.protocolTimeoutMs,
        ...(options.network ? { network: options.network } : {}),
      });
    } catch (error) {
      // If readiness failed before spawn, the durable marker is absent and the
      // unlaunched lease may be relinquished. Once launch was even *attempted*,
      // the marker forces manual recovery unless the owned tree is verified dead.
      try { await lease.releaseIfNoLaunch(); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'MANAGED_CDP_LAUNCH_OUTCOME_UNVERIFIED'); }
      throw error;
    }
    let client: TClient;
    try { client = options.createClient(handoff.puppeteer); }
    catch (error) {
      try { await lease.releaseAfterVerifiedStop(() => handoff.stopAndVerify()); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'MANAGED_CDP_STOP_UNVERIFIED'); }
      throw error;
    }
    const guard = new BrowserManagedCdpClientLeaseGuard(
      client, handoff, () => lease.releaseAfterVerifiedStop(() => handoff.stopAndVerify()),
    );
    return Object.freeze({
      client, connection: handoff.puppeteer, warnings: handoff.warnings,
      browserPid: handoff.browserPid,
      initialize: () => guard.initialize(), close: () => guard.close(),
    });
  }
}
