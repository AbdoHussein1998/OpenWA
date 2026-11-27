import type { BrowserRegistrySnapshot } from '../browser.manager';
import type { BrowserProviderDescriptor } from '../contracts/browser-provider-descriptor';
import type { BrowserPackageReference } from '../contracts/browser-package-reference';
import type { BrowserProfileKind, BrowserRuntimeKind } from '../contracts/browser-provider-descriptor';
import { BUILTIN_BROWSER_VERSION, LEGACY_BROWSER_VERSION } from '../contracts/browser-package-reference';

/** Immutable provider identity recorded with the existing durable switch journal. */
export interface BrowserSwitchProviderPin {
  readonly reference: BrowserPackageReference;
  readonly runtimeKind: BrowserRuntimeKind;
  readonly profileKind: BrowserProfileKind;
  /** Only an independently verified report may populate this for installed V2 packages. */
  readonly compatibilityReportSha256?: string;
}
const SHA = /^[a-f0-9]{64}$/;
const SEMVER = /^(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})(?:-[a-zA-Z0-9.-]+)?$/;
const RUNTIME: readonly string[] = ['chromium-direct', 'managed-cdp', 'container-cdp'];
const PROFILE: readonly string[] = ['chromium-user-data-dir', 'isolated-volume', 'ephemeral'];

export function parseBrowserSwitchProviderPin(value: unknown): BrowserSwitchProviderPin {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid browser provider pin');
  const pin = value as Record<string, unknown>;
  if (Object.keys(pin).some(key => !['reference', 'runtimeKind', 'profileKind', 'compatibilityReportSha256'].includes(key)) ||
      !pin.reference || typeof pin.reference !== 'object' || Array.isArray(pin.reference) ||
      !RUNTIME.includes(pin.runtimeKind as string) || !PROFILE.includes(pin.profileKind as string))
    throw new Error('Invalid browser provider pin');
  const ref = pin.reference as Record<string, unknown>;
  if (Object.keys(ref).some(key => !['providerId', 'version', 'origin', 'artifactSha256'].includes(key)) ||
      typeof ref.providerId !== 'string' || !/^[a-z][a-z0-9-]{2,39}$/.test(ref.providerId) ||
      typeof ref.version !== 'string' ||
      !['built-in', 'legacy-v1-manifest', 'installed-package'].includes(ref.origin as string))
    throw new Error('Invalid browser provider reference');
  const validLegacy = ref.origin === 'built-in' && ref.version === BUILTIN_BROWSER_VERSION ||
    ref.origin === 'legacy-v1-manifest' && ref.version === LEGACY_BROWSER_VERSION;
  const validInstalled = ref.origin === 'installed-package' && SEMVER.test(ref.version) &&
    typeof ref.artifactSha256 === 'string' && SHA.test(ref.artifactSha256) &&
    typeof pin.compatibilityReportSha256 === 'string' && SHA.test(pin.compatibilityReportSha256);
  if (!validLegacy && !validInstalled ||
      (validLegacy && (ref.artifactSha256 !== undefined || pin.compatibilityReportSha256 !== undefined)))
    throw new Error('Browser provider pin has inconsistent origin/version/evidence');
  return Object.freeze({
    reference: Object.freeze({ providerId: ref.providerId, version: ref.version,
      origin: ref.origin, ...(validInstalled ? { artifactSha256: ref.artifactSha256 } : {}) }) as BrowserPackageReference,
    runtimeKind: pin.runtimeKind as BrowserRuntimeKind,
    profileKind: pin.profileKind as BrowserProfileKind,
    ...(validInstalled ? { compatibilityReportSha256: pin.compatibilityReportSha256 as string } : {}),
  });
}

export function pinBrowserProvider(descriptor: BrowserProviderDescriptor,
  compatibilityReportSha256?: string): BrowserSwitchProviderPin {
  return parseBrowserSwitchProviderPin({
    reference: descriptor.reference, runtimeKind: descriptor.runtimeKind,
    profileKind: descriptor.profileKind,
    ...(compatibilityReportSha256 ? { compatibilityReportSha256 } : {}),
  });
}

export function matchesBrowserProviderPin(snapshot: BrowserRegistrySnapshot,
  browserType: string, pin: BrowserSwitchProviderPin): boolean {
  if (!snapshot.has(browserType)) return false;
  const descriptor = snapshot.resolveProvider(browserType).descriptor;
  return descriptor.reference.providerId === pin.reference.providerId &&
    descriptor.reference.version === pin.reference.version &&
    descriptor.reference.origin === pin.reference.origin &&
    descriptor.reference.artifactSha256 === pin.reference.artifactSha256 &&
    descriptor.runtimeKind === pin.runtimeKind && descriptor.profileKind === pin.profileKind;
}
