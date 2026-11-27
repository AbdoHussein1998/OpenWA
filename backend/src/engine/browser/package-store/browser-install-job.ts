import type { BrowserPackageReservation, InstalledBrowserReference } from './browser-package-metadata';
import type { BrowserInstallationLeaseProvider } from './browser-package-lock';

export interface BrowserInstallDownloadProgress {
  readonly artifactId: string;
  readonly attempt: number;
  readonly bytesReceived: number;
  readonly totalBytes?: number;
}

/** Durable installation job states (including historical job records). */
export type BrowserInstallJobState =
  | 'queued' | 'acquiring-lease' | 'fetching' | 'verifying' | 'staging'
  | 'publishing' | 'artifact-published' | 'preparing' | 'checking-compatibility' | 'registry-published'
  | 'complete' | 'ready' | 'blocked' | 'failed' | 'cancel-requested' | 'cancelled'
  | 'recovery-required';

/** Point-in-time installation evidence, never a runtime admission authority. */
export interface BrowserInstallReadiness {
  readonly hostRunnable: boolean;
  readonly declaredProxyMode: 'none' | 'host-private-channel-v1';
  readonly verifiedNetworkSupport: 'unknown';
  readonly nativeProbe: 'not-run';
  readonly blockers: readonly string[];
  readonly registryGeneration?: number;
}

export function isTerminalBrowserInstallState(state: BrowserInstallJobState): boolean {
  return ['complete', 'ready', 'blocked', 'failed', 'cancelled', 'recovery-required'].includes(state);
}

export interface BrowserInstallJob {
  readonly id: string;
  readonly package: BrowserPackageReservation;
  readonly state: BrowserInstallJobState;
  readonly progressPercent: number;
  readonly revision: number;
  readonly download?: BrowserInstallDownloadProgress;
  /** Conservative temporary workspace reservation; internal, not returned by HTTP. */
  readonly workspaceBytes?: number;
  /** Distinguishes queued cancellation from a cancellation of an owned worker. */
  readonly workerClaimed?: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly failureCode?: string;
  /** True only after the exact artifact metadata commit is observed. */
  readonly artifactPublished?: boolean;
  readonly readiness?: BrowserInstallReadiness;
  /** HTTP retry token; no secrets or payload material. */
  readonly idempotencyKey?: string;
  readonly source?: 'upload' | 'catalog' | 'catalog-v3' | 'file-v3';
  readonly catalogId?: string;
}

export interface BrowserInstallJobProgressEvent {
  readonly jobId: string;
  readonly revision: number;
  readonly download?: BrowserInstallDownloadProgress;
  readonly state: BrowserInstallJobState;
  readonly progressPercent: number;
  readonly timestamp: string;
  /** Never include CDP endpoints/tokens, license keys, proxy credentials or paths to session profiles. */
  readonly code?: string;
  readonly artifactPublished?: boolean;
}

/**
 * Streaming installation contract.
 * - Persist job + metadata before side effects.
 * - Acquire a fencing/renewable installation lease before fetching/staging.
 * - Cancel before publishing, never halfway through atomic publication.
 * - After restart, reconcile stages and quarantine ambiguous artifacts.
 * - Never execute uploaded JS, npm/apt/PowerShell/shell hooks or installers.
 */
export interface BrowserInstallJobCoordinator {
  readonly installationLeases: BrowserInstallationLeaseProvider;
  enqueueSignedFile(uploadPath: string, idempotencyKey?: string): Promise<BrowserInstallJob>;
  enqueueApprovedCatalog(catalogId: string, idempotencyKey?: string): Promise<BrowserInstallJob>;
  getJob(jobId: string): Promise<BrowserInstallJob | null>;
  requestCancellation(jobId: string): Promise<BrowserInstallJob>;
  recoverInterruptedJobs(): Promise<readonly BrowserInstallJob[]>;
  subscribe(observer: (event: BrowserInstallJobProgressEvent) => void): () => void;
  getPinnedReference(jobId: string): Promise<InstalledBrowserReference | null>;
}
