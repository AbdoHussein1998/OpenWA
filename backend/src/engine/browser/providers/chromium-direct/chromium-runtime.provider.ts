import { DIRECT_NETWORK, NETWORK_PROXY_PROTOCOLS, assertChromiumNetwork, NetworkConfigurationError } from '../../../network/effective-network-config';
import type { BrowserInterface } from '../../interfaces/browser.interface';
import {
  BUILTIN_BROWSER_VERSION,
  LEGACY_BROWSER_VERSION,
  BrowserPlatformError,
  sameBrowserReference,
  type BrowserLaunchRequest,
  type BrowserProviderDescriptor,
  type BrowserRuntimePreparation,
  type BrowserRuntimeProvider,
  type BrowserSupportedPlatform,
} from '../../contracts';

const SAFE_VENDOR_ARGS = new Set([
  '--no-first-run', '--no-default-browser-check', '--disable-default-apps', '--disable-gpu',
]);

export interface ChromiumRuntimeRegistration {
  readonly displayName: string;
  readonly source: 'built-in' | 'installed';
  /** Optional declarations only; no platform or browser availability implied. */
  readonly supportedPlatforms?: readonly BrowserSupportedPlatform[];
}

/** Shared direct Chromium preparation. No process launch or profile allocation.
 * All direct drivers, including transitional manifest and standalone drivers,
 * use the same strict vendor argument policy.
 */
export class ChromiumRuntimeProvider implements BrowserRuntimeProvider {
  readonly descriptor: BrowserProviderDescriptor;

  constructor(
    private readonly driver: BrowserInterface,
    registration: ChromiumRuntimeRegistration,
  ) {
    const reference = Object.freeze({
      providerId: driver.type,
      version: registration.source === 'built-in' ? BUILTIN_BROWSER_VERSION : LEGACY_BROWSER_VERSION,
      origin: registration.source === 'built-in' ? 'built-in' as const : 'legacy-v1-manifest' as const,
    });
    this.descriptor = Object.freeze({
      reference,
      displayName: registration.displayName,
      runtimeKind: 'chromium-direct' as const,
      profileKind: 'chromium-user-data-dir' as const,
      // No unverified platform or Web API support claims are synthesized.
      supportedPlatforms: Object.freeze([...(registration.supportedPlatforms ?? [])].map(p => Object.freeze({ ...p }))),
      declaredCapabilities: Object.freeze([] as string[]),
      declaredNetworkCapabilities: Object.freeze(NETWORK_PROXY_PROTOCOLS.flatMap(protocol => [
        Object.freeze({ protocol, authentication: 'none' as const, support: 'declared-supported' as const }),
        Object.freeze({ protocol, authentication: 'username-password' as const,
          support: protocol === 'http' || protocol === 'https' ? 'declared-supported' as const : 'unsupported' as const }),
      ])),
    });
  }

  /** Only reviewed non-ownership, non-network and non-security switches are
   * accepted from source-registered vendors. New flags require a policy review. */
  private validateVendorArgs(args: readonly string[]): void {
    if (args.some(arg => !SAFE_VENDOR_ARGS.has(arg))) {
      throw new BrowserPlatformError('BROWSER_PREPARATION_FAILED', this.descriptor.reference.providerId);
    }
  }

  async prepare(request: BrowserLaunchRequest): Promise<BrowserRuntimePreparation> {
    if (request.proxy) throw new NetworkConfigurationError('PROXY_ROUTING_UNSUPPORTED');
    assertChromiumNetwork(request.network ?? DIRECT_NETWORK);
    const expected = this.descriptor.reference;
    if (!sameBrowserReference(request.reference, expected)) {
      throw new BrowserPlatformError('PROVIDER_VERSION_MISMATCH', expected.providerId);
    }
    // The driver is only trusted to resolve its own executable and vendor
    // arguments. It must not allocate a profile or generate session/lease flags.
    const executablePath = await this.driver.resolveExecutablePath(request.executable ?? {});
    const vendorArgs = [...this.driver.getBrowserSpecificArgs()];
    this.validateVendorArgs(vendorArgs);
    return Object.freeze({
      kind: 'chromium-direct' as const,
      executablePath,
      vendorArgs: Object.freeze(vendorArgs),
    });
  }
}
