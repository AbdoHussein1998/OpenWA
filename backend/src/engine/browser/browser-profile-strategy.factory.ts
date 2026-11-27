import type { BrowserProviderDescriptor } from './contracts/browser-provider-descriptor';
import type { BrowserProfileStrategy, BrowserProfileStoragePolicy } from './contracts/browser-profile-strategy';
import { BrowserProfileManager } from './browser-profile.manager';
import { resolveBrowserProfileNamespace } from './browser-profile-namespace';
import { getLegacyBrowserManager, type BrowserProviderRegistry } from './browser.manager';
import { ChromiumUserDataProfileStrategy } from './chromium-profile.strategy';
import { BrowserPlatformError } from './contracts/browser-runtime-error';

/**
 * The P3 policy gate is intentionally restrictive: an installed independent
 * engine may be discovered and tested, but cannot become a persistent WhatsApp
 * runtime merely because its manifest *claims* durable profile support.
 */
export class BrowserProfileStrategyFactory {
  constructor(
    private readonly profileRoot: string,
    private readonly registry: BrowserProviderRegistry = getLegacyBrowserManager(),
  ) {}

  describe(descriptor: BrowserProviderDescriptor): BrowserProfileStoragePolicy {
    if (descriptor.runtimeKind !== 'chromium-direct' ||
        descriptor.profileKind !== 'chromium-user-data-dir') {
      const formatMajor = descriptor.reference.origin === 'installed-package'
        ? resolveBrowserProfileNamespace(this.profileRoot, descriptor.reference).formatMajor
        : 0;
      return Object.freeze({
        format: descriptor.profileKind,
        formatMajor,
        persistent: descriptor.profileKind !== 'ephemeral',
        checkpointPolicy: 'unsupported' as const,
        durableWhatsAppApproved: false,
      });
    }
    // Chromium support is backward-compatible, but this is NOT a claim that a
    // newly installed browser's auth state has passed restore testing.
    const current = descriptor.reference.origin === 'built-in';
    const namespace = resolveBrowserProfileNamespace(this.profileRoot, descriptor.reference);
    return Object.freeze({
      format: 'chromium-user-data-dir' as const,
      formatMajor: namespace.formatMajor,
      persistent: true,
      checkpointPolicy: 'snapshot-required' as const,
      durableWhatsAppApproved: current,
    });
  }

  resolve(descriptor: BrowserProviderDescriptor): BrowserProfileStrategy {
    const policy = this.describe(descriptor);
    if (policy.format !== 'chromium-user-data-dir' || descriptor.runtimeKind !== 'chromium-direct') {
      throw new BrowserPlatformError('PROFILE_STRATEGY_UNSUPPORTED', descriptor.reference.providerId);
    }
    return new ChromiumUserDataProfileStrategy(
      new BrowserProfileManager(this.profileRoot, [], this.registry), this.registry,
    );
  }

  /** Must be called before P5/P7 enables any new durable browser provider. */
  assertDurableWhatsAppActivation(descriptor: BrowserProviderDescriptor): void {
    if (!this.describe(descriptor).durableWhatsAppApproved) {
      throw new BrowserPlatformError('INCOMPATIBLE_WEB_APIS', descriptor.reference.providerId);
    }
  }
}
