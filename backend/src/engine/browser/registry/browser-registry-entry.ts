import type { BrowserProviderDescriptor } from '../contracts/browser-provider-descriptor';
import type { BrowserPackageReference } from '../contracts/browser-package-reference';
import type { BrowserPackageRecord } from '../package-store/browser-package-metadata';

/** Catalog availability is not the active pointer or authorization to execute. */
export interface BrowserRegistryEntry {
  readonly descriptor: BrowserProviderDescriptor;
  readonly readiness: 'host-check-required' | 'verification-required' | 'recorded-evidence' | 'blocked';
  readonly verifiedNetworkSupport: 'unknown';
  readonly packageState?: BrowserPackageRecord['state'];
  readonly revision?: number;
  readonly recordedCompatibility?: Readonly<NonNullable<BrowserPackageRecord['compatibility']>>;
}

export interface BrowserPackageCatalog {
  listRecords(): readonly BrowserPackageRecord[];
  subscribeCatalog(listener: () => void): () => void;
}

export function browserReferenceKey(ref: BrowserPackageReference): string {
  return JSON.stringify([ref.origin, ref.providerId, ref.version, ref.artifactSha256 ?? null]);
}

export function installedRegistryEntry(record: BrowserPackageRecord): BrowserRegistryEntry {
  const descriptor: BrowserProviderDescriptor = Object.freeze({
    reference: Object.freeze({ ...record.reference }), displayName: record.reference.providerId,
    runtimeKind: record.runtimeKind, profileKind: record.profileKind,
    supportedPlatforms: Object.freeze([]), declaredCapabilities: Object.freeze([]),
  });
  const eligibleState = ['installed', 'available', 'compatible'].includes(record.state) &&
    record.runtimeKind === 'managed-cdp' && record.profileKind === 'isolated-volume';
  return Object.freeze({ descriptor, packageState: record.state, revision: record.revision,
    readiness: !eligibleState ? 'blocked' : record.state === 'compatible' && record.compatibility
      ? 'recorded-evidence' : 'verification-required', verifiedNetworkSupport: 'unknown',
    ...(record.compatibility ? { recordedCompatibility: Object.freeze({ ...record.compatibility }) } : {}),
  });
}
