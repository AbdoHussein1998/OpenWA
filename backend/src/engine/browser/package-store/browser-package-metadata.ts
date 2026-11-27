import { BUILT_IN_BROWSER_IDS } from '../registry/built-in-browser.registry';
import type { InstalledBrowserArtifactReference, BrowserProfileKind, BrowserRuntimeKind } from '../contracts';

/** P6 is preparation only: it describes artifacts without installing or executing them. */
export type BrowserPackageState =
  | 'discovered' | 'validated' | 'staged' | 'installed' | 'available' | 'compatible'
  | 'failed' | 'quarantined' | 'disabled' | 'removal-pending';

export type InstalledBrowserReference = InstalledBrowserArtifactReference;

export interface BrowserPackageReservation {
  readonly providerId: string;
  /** SemVer without a leading v; an installed release is immutable. */
  readonly version: string;
  /** SHA-256 of the immutable vendor artifact, not the extracted directory. */
  readonly artifactSha256: string;
  readonly runtimeKind: BrowserRuntimeKind;
  readonly profileKind: BrowserProfileKind;
}

export interface BrowserCompatibilityEvidence {
  readonly verifierVersion: string;
  readonly reportSha256: string;
  readonly checkedAt: string;
}

export interface BrowserPackageRecord {
  readonly schemaVersion: 2;
  readonly reference: InstalledBrowserReference;
  readonly runtimeKind: BrowserRuntimeKind;
  readonly profileKind: BrowserProfileKind;
  readonly state: BrowserPackageState;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Null until an installer safely publishes an artifact to this version's directory. */
  readonly installDirectory: string | null;
  /** Exact authenticated manifest bytes at publication (new V3 installs). */
  readonly manifestSha256?: string;
  readonly availabilityProbeId?: string;
  readonly compatibility?: BrowserCompatibilityEvidence;
  /** A bounded code, never a raw error message or secret-bearing stack trace. */
  readonly failureCode?: string;
}

export class BrowserPackageStoreError extends Error {
  constructor(readonly code:
    | 'INVALID_PACKAGE' | 'PACKAGE_EXISTS' | 'PACKAGE_NOT_FOUND' | 'INVALID_STATE'
    | 'CORRUPT_METADATA' | 'LOCK_BUSY' | 'LOCK_SCOPE_UNSUPPORTED'
    | 'STORAGE_UNSAFE' | 'PACKAGE_IN_USE', message: string) {
    super(message);
    this.name = 'BrowserPackageStoreError';
  }
}

const PACKAGE_ID = /^[a-z][a-z0-9-]{2,39}$/;
const RELEASE = /^(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SHA256 = /^[0-9a-f]{64}$/;
const CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
const PROBE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const RUNTIME_KINDS: readonly BrowserRuntimeKind[] = ['chromium-direct', 'managed-cdp', 'container-cdp'];
const PROFILE_KINDS: readonly BrowserProfileKind[] = ['chromium-user-data-dir', 'isolated-volume', 'ephemeral'];
const STATES: readonly BrowserPackageState[] = [
  'discovered', 'validated', 'staged', 'installed', 'available', 'compatible',
  'failed', 'quarantined', 'disabled', 'removal-pending',
];
const RESERVED_IDS = new Set([...BUILT_IN_BROWSER_IDS, 'global-active']);

function reject(message: string): never { throw new BrowserPackageStoreError('INVALID_PACKAGE', message); }

export function assertPackageIdentity(providerId: string, version: string): void {
  if (typeof providerId !== 'string' || !PACKAGE_ID.test(providerId) || RESERVED_IDS.has(providerId))
    reject('Invalid or reserved browser package id');
  if (typeof version !== 'string' || version.length > 80 || !RELEASE.test(version))
    reject('Browser package version must be a valid SemVer release');
}

export function assertSha256(hash: string): void {
  if (typeof hash !== 'string' || !SHA256.test(hash)) reject('Invalid artifact SHA-256');
}

export function validateReservation(input: BrowserPackageReservation): InstalledBrowserReference {
  if (!input || typeof input !== 'object') reject('Missing browser package reservation');
  assertPackageIdentity(input.providerId, input.version);
  assertSha256(input.artifactSha256);
  if (!RUNTIME_KINDS.includes(input.runtimeKind) || !PROFILE_KINDS.includes(input.profileKind))
    reject('Unsupported browser runtime or profile strategy');
  return Object.freeze({
    providerId: input.providerId, version: input.version,
    origin: 'installed-package' as const, artifactSha256: input.artifactSha256,
  });
}

export function assertFailureCode(code: string): void {
  if (typeof code !== 'string' || !CODE.test(code)) reject('Failure must be a bounded non-sensitive code');
}

export function assertProbeId(probe: string): void {
  if (typeof probe !== 'string' || !PROBE.test(probe)) reject('Invalid availability probe id');
}

export function assertCompatibilityEvidence(evidence: BrowserCompatibilityEvidence): void {
  if (!evidence || typeof evidence !== 'object') reject('Missing compatibility evidence');
  if (Object.keys(evidence).some(key => !['verifierVersion', 'reportSha256', 'checkedAt'].includes(key)))
    reject('Unsupported compatibility evidence field');
  assertProbeId(evidence.verifierVersion);
  assertSha256(evidence.reportSha256);
  if (typeof evidence.checkedAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(evidence.checkedAt) ||
    !Number.isFinite(Date.parse(evidence.checkedAt))) reject('Invalid compatibility timestamp');
}

const RECORD_FIELDS = new Set([
  'schemaVersion', 'reference', 'runtimeKind', 'profileKind', 'state', 'revision',
  'createdAt', 'updatedAt', 'installDirectory', 'availabilityProbeId', 'compatibility', 'failureCode', 'manifestSha256',
]);
/** Treat metadata on disk as untrusted even though files are stored under a private root. */
export function parseBrowserPackageRecord(raw: unknown): BrowserPackageRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new BrowserPackageStoreError('CORRUPT_METADATA', 'Invalid package record');
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some(key => !RECORD_FIELDS.has(key)) || value.schemaVersion !== 2 ||
      !value.reference || typeof value.reference !== 'object' || Array.isArray(value.reference))
    throw new BrowserPackageStoreError('CORRUPT_METADATA', 'Unsupported package record schema');
  const ref = value.reference as Record<string, unknown>;
  if (Object.keys(ref).some(key => !['providerId', 'version', 'origin', 'artifactSha256'].includes(key)) ||
    ref.origin !== 'installed-package')
    throw new BrowserPackageStoreError('CORRUPT_METADATA', 'Invalid package reference');
  try {
    validateReservation({
      providerId: ref.providerId as string, version: ref.version as string,
      artifactSha256: ref.artifactSha256 as string,
      runtimeKind: value.runtimeKind as BrowserRuntimeKind, profileKind: value.profileKind as BrowserProfileKind,
    });
    if (!STATES.includes(value.state as BrowserPackageState) || !Number.isSafeInteger(value.revision) ||
        (value.revision as number) < 0 ||
        typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt)) ||
        typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt)) ||
        (value.installDirectory !== null && typeof value.installDirectory !== 'string')) reject('Invalid package state metadata');
    if (value.manifestSha256 !== undefined) assertSha256(value.manifestSha256 as string);
    if (value.failureCode !== undefined) assertFailureCode(value.failureCode as string);
    if (value.availabilityProbeId !== undefined) assertProbeId(value.availabilityProbeId as string);
    if (value.compatibility !== undefined) assertCompatibilityEvidence(value.compatibility as BrowserCompatibilityEvidence);
    if (['installed', 'available', 'compatible'].includes(value.state as string) && !value.installDirectory)
      reject('Installed states require a committed artifact directory');
    if (['available', 'compatible'].includes(value.state as string) && !value.availabilityProbeId)
      reject('Available states require a recorded availability probe');
    if (value.state === 'compatible' && !value.compatibility) reject('Compatible state requires verified report metadata');
    return value as unknown as BrowserPackageRecord;
  } catch {
    throw new BrowserPackageStoreError('CORRUPT_METADATA', 'Corrupt browser package metadata');
  }
}

/** Deliberately no implicit recovery: an unexpected transition fails closed. */
const ALLOWED: Record<BrowserPackageState, readonly BrowserPackageState[]> = {
  discovered: ['validated', 'failed', 'quarantined'],
  validated: ['staged', 'failed', 'quarantined'],
  staged: ['installed', 'failed', 'quarantined'],
  installed: ['available', 'failed', 'quarantined', 'disabled', 'removal-pending'],
  available: ['compatible', 'failed', 'quarantined', 'disabled', 'removal-pending'],
  compatible: ['failed', 'quarantined', 'disabled', 'removal-pending'],
  failed: ['quarantined', 'disabled', 'removal-pending'],
  quarantined: ['disabled', 'removal-pending'],
  disabled: ['installed', 'removal-pending'],
  'removal-pending': [],
};

export function assertPackageTransition(from: BrowserPackageState, to: BrowserPackageState): void {
  if (!ALLOWED[from]?.includes(to))
    throw new BrowserPackageStoreError('INVALID_STATE', `Browser package cannot transition from ${from} to ${to}`);
}
