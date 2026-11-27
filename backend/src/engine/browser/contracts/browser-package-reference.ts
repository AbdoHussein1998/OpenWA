/**
 * A stable browser provider identity, independent of how its bits are obtained.
 *
 * Legacy V1 manifests and built-in drivers have no installed package version;
 * their compatibility markers MUST NOT be presented as installed binary versions.
 * P6 will introduce verified, immutable versions and package checksums.
 */
export type BrowserProviderOrigin = 'built-in' | 'legacy-v1-manifest' | 'installed-package';

export interface BrowserPackageReference {
  readonly providerId: string;
  readonly version: string;
  readonly origin: BrowserProviderOrigin;
  /** SHA-256 of a verified, immutable artifact; absent for built-ins and V1. */
  readonly artifactSha256?: string;
}

export const LEGACY_BROWSER_VERSION = 'unversioned-v1' as const;
export const BUILTIN_BROWSER_VERSION = 'built-in' as const;

/** Exact identity for new registry consumers; legacy readers retain BrowserPackageReference. */
export interface BuiltInBrowserReference extends BrowserPackageReference {
  readonly origin: 'built-in';
  readonly artifactSha256?: never;
}
export interface InstalledBrowserArtifactReference extends BrowserPackageReference {
  readonly origin: 'installed-package';
  readonly artifactSha256: string;
}
export interface LegacyBrowserReference extends BrowserPackageReference {
  readonly origin: 'legacy-v1-manifest';
  readonly artifactSha256?: never;
}
export type BrowserProviderReference = BuiltInBrowserReference | InstalledBrowserArtifactReference;
/** Trusted detected executable identity, not a signed package hash. */
export interface BuiltInBrowserExecutableIdentity {
  readonly reference: BuiltInBrowserReference;
  readonly implementationVersion: string;
  readonly executableSha256: string;
}

export function sameBrowserReference(left: BrowserPackageReference, right: BrowserPackageReference): boolean {
  return left.providerId === right.providerId && left.version === right.version &&
    left.origin === right.origin && left.artifactSha256 === right.artifactSha256;
}
