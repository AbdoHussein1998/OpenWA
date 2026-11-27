import type { EffectiveNetworkConfig } from '../../network/effective-network-config';
import type { BrowserExecutableOptions } from '../interfaces/browser.interface';
import type { BrowserPackageReference } from './browser-package-reference';
import type { BrowserProviderDescriptor } from './browser-provider-descriptor';
import type { BrowserProfileAllocation } from './browser-profile-strategy';
import type { ManagedBrowserHandle } from './browser-runtime-handle';

/**
 * Runtime preparation is not session startup. No implementation may create a
 * second Chromium process merely to return the direct-launch plan.
 */
export interface BrowserLaunchRequest {
  readonly sessionId: string;
  readonly reference: BrowserPackageReference;
  /** This marker is secret and reserved for session-owned process supervision. */
  readonly ownerToken: string;
  /** Profile storage may be a host directory, container volume, or ephemeral. */
  readonly profile: BrowserProfileAllocation;
  readonly headless: boolean;
  readonly executable?: BrowserExecutableOptions;
  /** Transitional optional input; production launch paths supply explicit network intent. */
  readonly network?: EffectiveNetworkConfig;
  /** @deprecated Unresolved historical proxy input; never silently ignore. */
  readonly proxy?: { readonly server: string; readonly credentialsRef?: string };
}

/**
 * A direct-launch plan consumed by the EXISTING whatsapp-web.js lifecycle.
 * Session flags, userDataDir, proxy and sandbox policy are still constructed
 * by the lifecycle. The provider contributes only executable + vendor flags.
 */
export interface ChromiumDirectPreparation {
  readonly kind: 'chromium-direct';
  readonly executablePath: string;
  readonly vendorArgs: readonly string[];
}

export interface ManagedCdpPreparation {
  readonly kind: 'managed-cdp' | 'container-cdp';
  readonly handle: ManagedBrowserHandle;
}

export type BrowserRuntimePreparation = ChromiumDirectPreparation | ManagedCdpPreparation;

/**
 * Future P5 lifecycle adapter consumes this contract. P1 registers only the
 * legacy Chromium-direct adapter; managed CDP is a type, not an enabled mode.
 */
export interface BrowserRuntimeProvider {
  readonly descriptor: BrowserProviderDescriptor;
  prepare(request: BrowserLaunchRequest): Promise<BrowserRuntimePreparation>;
}
