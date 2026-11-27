import { DIRECT_NETWORK, assertDirectOnlyNetwork, type EffectiveNetworkConfig } from '../../network/effective-network-config';
import type { BrowserV2ReadinessProjection } from '../compatibility/browser-v2-readiness-projection';
import type { BrowserPackageStore } from '../package-store/browser-package-store';
import type { InstalledBrowserReference, BrowserPackageRecord } from '../package-store/browser-package-metadata';
import type { BrowserProviderDescriptor } from '../contracts/browser-provider-descriptor';
import { assertLocalBrowserCdpEndpoint } from '../browser-cdp-endpoint-policy';
import { BrowserIsolatedVolumeAllocator } from './browser-isolated-volume-allocator';
import type { BrowserManagedCdpProbeHarness, BrowserIsolatedCdpSession, IsolatedCdpProbeLease } from './browser-managed-cdp-probe-harness';

/** A browser-feature failure is advisory; a failed security or ownership check is not. */
export class ManagedCdpHandoffError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'ManagedCdpHandoffError'; }
}
const refuse = (code: string): never => { throw new ManagedCdpHandoffError(code); };

/**
 * The precise Puppeteer *connect* options consumed by whatsapp-web.js 1.34.8.
 * Unlike Chromium direct launch, CDP attach MUST NOT carry executablePath,
 * userDataDir or driver flags: the already-owned process is launched separately.
 */
export interface ManagedCdpPuppeteerConnectOptions {
  readonly browserWSEndpoint: string;
  readonly protocolTimeout?: number;
}
export interface ManagedCdpWhatsAppHandoff {
  readonly reference: InstalledBrowserReference;
  readonly puppeteer: ManagedCdpPuppeteerConnectOptions;
  readonly warnings: readonly { readonly checkId: string; readonly code: string; readonly consequence: string }[];
  readonly browserPid: number;
  isAlive(): Promise<boolean>;
  /** Must finish BEFORE caller releases the WhatsApp filesystem profile lease. */
  stopAndVerify(): Promise<void>;
}

export type ManagedCdpSessionLauncher = Pick<BrowserManagedCdpProbeHarness, 'launchForOwnedSession'>;
export type ManagedCdpTrustReader = Pick<BrowserV2ReadinessProjection, 'view'>;

/**
 * I5c core for a future versioned WhatsApp engine provider. Does not change
 * browser selection, write an active pointer, or offer an activation endpoint.
 *
 * Open procedure: exact stored version + immutable digest -> authenticated
 * I4 security evidence (optional features may warn) -> trusted I3 launcher ->
 * revalidate lease and metadata revision -> return a private CDP endpoint.
 *
 * The caller must destroy the WhatsApp Client then call stopAndVerify(), and
 * only then release the profile lease. Puppeteer.disconnect()/close() alone is
 * never accepted as proof that a managed browser has exited.
 */
export class BrowserManagedCdpWhatsAppHandoff {
  constructor(
    private readonly packages: Pick<BrowserPackageStore, 'get'>,
    private readonly readiness: ManagedCdpTrustReader,
    private readonly launcher: ManagedCdpSessionLauncher,
    private readonly volumes: BrowserIsolatedVolumeAllocator,
    /** Trusted production composition rechecks host policy on each handoff. */
    private readonly assertProductionAdmission?: (reference: InstalledBrowserReference,
      warnings: readonly { code: string }[]) => Promise<void>,
  ) {}

  private async stored(reference: InstalledBrowserReference): Promise<BrowserPackageRecord> {
    if (!reference || reference.origin !== 'installed-package') refuse('PROVIDER_REFERENCE_INVALID');
    const record = await this.packages.get(reference.providerId, reference.version);
    if (!record || record.reference.origin !== reference.origin ||
        record.reference.providerId !== reference.providerId ||
        record.reference.version !== reference.version ||
        record.reference.artifactSha256 !== reference.artifactSha256 ||
        record.runtimeKind !== 'managed-cdp' || record.profileKind !== 'isolated-volume' ||
        record.state !== 'compatible' || !record.installDirectory || !record.compatibility) {
      refuse('PROVIDER_VERSION_NOT_ATTESTED');
    }
    return record!;
  }

  private async trusted(record: BrowserPackageRecord): Promise<readonly { checkId: string; code: string; consequence: string }[]> {
    const view = await this.readiness.view(record);
    if (!view.securityReadiness || view.artifactSha256 !== record.reference.artifactSha256 ||
        view.providerId !== record.reference.providerId || view.version !== record.reference.version ||
        !view.trustedReportAvailable || !['ready', 'ready-with-warnings'].includes(view.status)) {
      refuse('TRUSTED_RUNTIME_READINESS_REQUIRED');
    }
    await this.assertProductionAdmission?.(record.reference, view.warnings);
    return view.warnings.map(w => ({ checkId: w.checkId, code: w.code, consequence: w.consequence }));
  }

  async open(input: {
    descriptor: BrowserProviderDescriptor;
    reference: InstalledBrowserReference;
    lease: IsolatedCdpProbeLease;
    protocolTimeoutMs?: number;
    network?: EffectiveNetworkConfig;
  }): Promise<ManagedCdpWhatsAppHandoff> {
    assertDirectOnlyNetwork(input.network ?? DIRECT_NETWORK);
    const { descriptor, reference, lease } = input;
    if (!descriptor || descriptor.reference.origin !== 'installed-package' ||
        descriptor.reference.providerId !== reference.providerId ||
        descriptor.reference.version !== reference.version ||
        descriptor.reference.artifactSha256 !== reference.artifactSha256 ||
        descriptor.runtimeKind !== 'managed-cdp' || descriptor.profileKind !== 'isolated-volume') {
      refuse('PROVIDER_PIN_MISMATCH');
    }
    if (!lease || !lease.ownerToken || !lease.sessionId || !lease.profileIdentity) refuse('PROFILE_LEASE_REQUIRED');
    // Explicitly tie profile identity to provider + major-version isolation.
    const allocation = this.volumes.allocate(lease.sessionId, reference);
    if (lease.profileIdentity !== allocation.storagePath) refuse('PROFILE_NAMESPACE_MISMATCH');
    const timeout = input.protocolTimeoutMs;
    if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 0x7fffffff))
      refuse('PROTOCOL_TIMEOUT_INVALID');
    await lease.assertCurrent();
    const before = await this.stored(reference);
    const warnings = await this.trusted(before);
    await lease.assertCurrent();
    let session: BrowserIsolatedCdpSession | undefined;
    try {
      session = await this.launcher.launchForOwnedSession({ descriptor, reference, lease, volumes: this.volumes });
      assertLocalBrowserCdpEndpoint(session.connection.browserWSEndpoint);
      if (session.reference.origin !== 'installed-package' ||
          session.reference.providerId !== reference.providerId ||
          session.reference.version !== reference.version ||
          session.reference.artifactSha256 !== reference.artifactSha256 ||
          session.identity.ownerToken !== lease.ownerToken ||
          session.identity.sessionId !== lease.sessionId ||
          session.identity.profileIdentity !== lease.profileIdentity ||
          !session.identity.browser || session.identity.browser.pid <= 0) {
        refuse('CDP_RUNTIME_IDENTITY_MISMATCH');
      }
      await lease.assertCurrent();
      // The package record is mutable even though its signed artifact is immutable.
      // Never attach if a verifier reassessed/quarantined it during launch.
      const after = await this.stored(reference);
      if (after.revision !== before.revision ||
          after.compatibility?.reportSha256 !== before.compatibility?.reportSha256)
        refuse('PROVIDER_CHANGED_DURING_LAUNCH');
      await this.trusted(after);
      // Recheck the lease and listener after asynchronous readiness work. This
      // is point-in-time evidence, not a protected Puppeteer transport.
      await lease.assertCurrent();
      await session.assertCdpOwned();
      return Object.freeze({ reference,
        puppeteer: Object.freeze({ browserWSEndpoint: session.connection.browserWSEndpoint,
          ...(timeout !== undefined ? { protocolTimeout: timeout } : {}) }),
        warnings: Object.freeze(warnings), browserPid: session.identity.browser!.pid,
        isAlive: () => session!.isAlive(),
        stopAndVerify: () => session!.stopAndVerify(),
      });
    } catch (error) {
      if (!session) throw error; // The launcher owns recovery after a failed spawn.
      try { await session.stopAndVerify(); }
      catch (cleanupError) {
        // Keep lease: caller must see the uncertain exit, never retry into profile.
        throw new AggregateError([error, cleanupError], 'MANAGED_CDP_STOP_UNVERIFIED');
      }
      throw error;
    }
  }
}
