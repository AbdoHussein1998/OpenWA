import type { BrowserDeclaredNetworkCapability } from './browser-network-capability';
import type { BrowserPackageReference, BrowserProviderReference } from './browser-package-reference';

/** These are supported platform claims, NOT evidence that a binary is installed. */
export type BrowserHostOs = 'linux' | 'win32' | 'darwin';
export type BrowserHostArch = 'x64' | 'arm64' | 'arm' | 'ia32' | 'any';

export type BrowserRuntimeKind = 'chromium-direct' | 'managed-cdp' | 'container-cdp';
export type BrowserProfileKind = 'chromium-user-data-dir' | 'isolated-volume' | 'ephemeral';

export interface BrowserSupportedPlatform {
  readonly os: BrowserHostOs;
  readonly arch: BrowserHostArch;
}

/**
 * An immutable description of a provider, not a health/availability report.
 * Capabilities supplied by a package are UNTRUSTED claims until independently
 * verified by a version-pinned compatibility probe.
 */
export interface BrowserProviderDescriptor {
  readonly reference: BrowserPackageReference;
  readonly displayName: string;
  readonly runtimeKind: BrowserRuntimeKind;
  readonly profileKind: BrowserProfileKind;
  readonly supportedPlatforms: readonly BrowserSupportedPlatform[];
  readonly declaredCapabilities: readonly string[];
  /** Missing declarations mean unknown, never verified. */
  readonly declaredNetworkCapabilities?: readonly BrowserDeclaredNetworkCapability[];
}

/** New registry entries use exact canonical identity; old readers migrate in Phase 3. */
export type CanonicalBrowserProviderDescriptor = Omit<BrowserProviderDescriptor, 'reference'> & {
  readonly reference: BrowserProviderReference;
};
