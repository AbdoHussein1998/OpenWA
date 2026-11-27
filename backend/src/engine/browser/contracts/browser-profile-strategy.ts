import type { BrowserPackageReference } from './browser-package-reference';
import type { BrowserProfileKind } from './browser-provider-descriptor';

export type BrowserProfileCheckpointPolicy = 'copy-verified' | 'snapshot-required' | 'unsupported';

/**
 * Profile format and namespace are separate from process/lease ownership.
 * A package's declared format is NOT evidence that auth persists or can migrate.
 */
export interface BrowserProfileStoragePolicy {
  readonly format: BrowserProfileKind;
  readonly formatMajor: number;
  readonly persistent: boolean;
  readonly checkpointPolicy: BrowserProfileCheckpointPolicy;
  /** false until a version-pinned persistence test explicitly approves activation. */
  readonly durableWhatsAppApproved: boolean;
}

export interface BrowserProfileAllocation {
  readonly sessionId: string;
  readonly reference: BrowserPackageReference;
  readonly strategyKind: BrowserProfileKind;
  /** Only present for filesystem-based strategies, never presumed Chromium-compatible. */
  readonly storagePath?: string;
  readonly persistent: boolean;
  /** Provider/major-format namespace, NOT a path supplied by an uploaded manifest. */
  readonly namespace?: string;
}

export interface BrowserProfileLease {
  readonly sessionId: string;
  /** Keep secret. Release ONLY after independently verifying runtime shutdown. */
  readonly ownerToken: string;
  releaseAfterVerifiedStop(): Promise<void>;
}

export interface BrowserProfileCheckpoint {
  readonly profile: BrowserProfileAllocation;
  readonly checkpointId: string;
  /** The original profile must remain untouched for rollback. */
  readonly storagePath?: string;
}

/**
 * The runtime-neutral surface. Do not put Chromium Singleton* or Puppeteer
 * userDataDir operations here: those belong to a Chromium-only adapter.
 */
export interface BrowserProfileStrategy {
  readonly kind: BrowserProfileKind;
  readonly checkpointPolicy: BrowserProfileCheckpointPolicy;
  allocate(sessionId: string, reference: BrowserPackageReference): Promise<BrowserProfileAllocation>;
  preflight(profile: BrowserProfileAllocation): Promise<void>;
  acquireExclusiveLease(profile: BrowserProfileAllocation): Promise<BrowserProfileLease>;
  checkpoint(profile: BrowserProfileAllocation): Promise<BrowserProfileCheckpoint>;
  restore(checkpoint: BrowserProfileCheckpoint, destination: BrowserProfileAllocation): Promise<void>;
}
