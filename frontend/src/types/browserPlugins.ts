/** Shared installed-package API; new installations require V3. */
export type BrowserPluginState =
  | 'discovered' | 'validated' | 'staged' | 'installed' | 'available' | 'compatible'
  | 'failed' | 'quarantined' | 'disabled' | 'removal-pending';

export type BrowserPluginJobState =
  | 'queued' | 'acquiring-lease' | 'fetching' | 'verifying' | 'staging'
  | 'publishing' | 'artifact-published' | 'preparing' | 'checking-compatibility' | 'registry-published'
  | 'complete' | 'ready' | 'blocked' | 'failed' | 'cancel-requested' | 'cancelled'
  | 'recovery-required';

export interface BrowserPluginReservation {
  providerId: string;
  version: string;
  artifactSha256: string;
  runtimeKind: 'chromium-direct' | 'managed-cdp' | 'container-cdp';
  profileKind: 'chromium-user-data-dir' | 'isolated-volume' | 'ephemeral';
}

export interface BrowserPluginPackage extends BrowserPluginReservation {
  state: BrowserPluginState;
  revision: number;
  createdAt: string;
  updatedAt: string;
  failureCode?: string;
  featureWarnings: string[];
  activationSupportedInI1: false;
}

export interface BrowserPluginReadiness {
  hostRunnable: boolean;
  declaredProxyMode: 'none' | 'host-private-channel-v1';
  verifiedNetworkSupport: 'unknown';
  nativeProbe: 'not-run';
  blockers: readonly string[];
  registryGeneration?: number;
}
export interface BrowserPluginRecheck extends Pick<BrowserPluginReservation, 'providerId' | 'version' | 'artifactSha256'> {
  revision: number;
  state: 'blocked';
  packageState: BrowserPluginState;
  checkedAt: string;
  readiness: BrowserPluginReadiness;
  activationEligible: false;
  noSessionsChanged: true;
}
export interface BrowserV3RuntimeDiagnostics {
  platform: string;
  architecture: string;
  cgroupMount: 'read-only' | 'writable' | 'unknown' | 'not-applicable';
  productionLauncherAvailable: boolean;
  protectedCdpRelayAvailable: boolean;
  proxyEgressCertified: boolean;
  compatibilityProbeAvailable: boolean;
  blockers: readonly string[];
}
export interface BrowserPluginJob {
  id: string;
  package: BrowserPluginReservation;
  state: BrowserPluginJobState;
  revision: number;
  progressPercent: number;
  createdAt: string;
  updatedAt: string;
  failureCode?: string;
  compatibilityNotice?: string;
  download?: BrowserPluginDownloadProgress;
  terminal?: boolean;
  artifactPublished?: boolean | null;
  activationReady?: boolean;
  readiness?: BrowserPluginReadiness;
}

export interface BrowserPluginDownloadProgress {
  artifactId: string;
  attempt: number;
  bytesReceived: number;
  totalBytes?: number;
}

export interface BrowserPluginCatalogEntry {
  catalogId: string;
  package: BrowserPluginReservation;
}

/** Retain this key for the same selected File or catalog release across retries. */
export function newBrowserPluginAttemptKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return 'openwa-browser-' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

export function activeBrowserPluginDownload(job: BrowserPluginJob | undefined): BrowserPluginDownloadProgress | undefined {
  const d = job?.download;
  if (!d || job?.state !== 'staging' || !Number.isSafeInteger(d.bytesReceived) || d.bytesReceived < 0 ||
    !Number.isSafeInteger(d.attempt) || d.attempt < 1 || !d.artifactId ||
    (d.totalBytes !== undefined && (!Number.isSafeInteger(d.totalBytes) || d.totalBytes <= 0 || d.bytesReceived > d.totalBytes))) return undefined;
  return d;
}

export type BrowserPluginInstallResult = BrowserPluginJob & { kind: 'package' };
export interface BrowserPublisherKey { id: string; spki: string; status: 'active' | 'deprecated' | 'revoked'; fingerprintSha256?: string; }
export interface BrowserPluginInstallationSettings {
  schemaVersion: 1; installationRequested: boolean; installationEnabled: boolean; deploymentAllowsInstallation: boolean;
}
export interface BrowserPublisher {
  publisherId: string; managed: boolean;
  keys: BrowserPublisherKey[];
}
export interface BrowserPluginCapabilities {
  automaticInstallationReadiness?: boolean;
  physicalRemovalEnabled?: boolean;
  enablePackageEnabled?: boolean;
  failedStagingCleanupEnabled?: boolean;
  installationSettings?: BrowserPluginInstallationSettings;
  unifiedUploadEnabled?: boolean;
  unifiedUploadPlatformBlocker?: string | null;
  maxUnifiedRequestBytes?: number;
  unifiedUploadRequiresContentLength?: boolean;
  unifiedUploadSlots?: number;
  v3Runtime?: BrowserV3RuntimeDiagnostics;
  installPreviewEnabled?: boolean;
  maxUnifiedZipBytes?: number;
  schemaVersion: 1;
  installationEnabled: boolean;
  catalogInstallEnabled: boolean;
  hostPreflightEnabled: boolean;
  permissionPreparationEnabled: boolean;
  compatibilityVerificationEnabled: boolean;
  trustedCompatibilityReportsEnabled: boolean;
  activationPreviewEnabled?: boolean;
  versionedActivationEnabled: boolean;
  versionedActivationStatusEnabled?: boolean;
  disableOrRemoveEnabled: boolean;
  jobEventStreamingEnabled: boolean;
  maxSignedZipBytes: number;
  supportedPluginSchemaVersions?: readonly number[];
  optionalFeaturePolicy: 'warn-only';
}

export interface BrowserPluginFinding {
  code: string;
  severity: 'blocker' | 'warning';
  remedy: string;
}

export interface BrowserPluginPreflight {
  /** From a freshly verified signed manifest; absent on older servers. */
  manifestSchemaVersion?: 2 | 3;
  providerId: string;
  version: string;
  artifactSha256: string;
  runtimeKind: BrowserPluginReservation['runtimeKind'];
  runnableOnHost: boolean;
  checkedAt: string;
  state: BrowserPluginState;
  host: { os: string; arch: string; abi: string; glibcVersion?: string };
  findings: BrowserPluginFinding[];
  featurePolicy: string;
  productionActivationEnabled: boolean;
}

export interface BrowserPluginCapabilityWarning {
  code: string;
  checkId: string;
  status: 'failed' | 'unsupported' | 'not-tested';
  consequence: string;
}

export interface BrowserPluginCompatibility {
  providerId: string;
  version: string;
  artifactSha256?: string;
  state: BrowserPluginState;
  status: 'verification-not-configured' | 'verification-required' | 'blocked' | 'ready' | 'ready-with-warnings';
  reasonCode?: string;
  recordedEvidence: boolean;
  trustedReportAvailable: boolean;
  securityReadiness?: boolean;
  activationEligible: false;
  warnings?: BrowserPluginCapabilityWarning[];
  checks?: Array<{ id: string; status: string; reasonCode?: string }>;
  checkedAt?: string;
  expiresAt?: string;
  optionalFeaturePolicy: 'warn-only';
}

export interface BrowserPluginActivationPreview {
  providerId: string;
  version: string;
  artifactSha256: string;
  runtimeKind: BrowserPluginReservation['runtimeKind'];
  profileKind: BrowserPluginReservation['profileKind'];
  compatibilityStatus: BrowserPluginCompatibility['status'];
  hostRunnable: boolean;
  hostFindings: Array<{ code: string; severity: string }>;
  warnings: BrowserPluginCapabilityWarning[];
  blockers: string[];
  mayActivate: boolean;
  noSessionsChanged: true;
}

export const TERMINAL_BROWSER_PLUGIN_JOB_STATES: ReadonlySet<BrowserPluginJobState> = new Set([
  'complete', 'ready', 'blocked', 'failed', 'cancelled', 'recovery-required',
]);

/** Prefer the server terminal flag. Historical jobs have only a state. */
export function isTerminalBrowserPluginJob(job: BrowserPluginJob): boolean {
  return job.terminal ?? TERMINAL_BROWSER_PLUGIN_JOB_STATES.has(job.state);
}

/** A stable revision is authoritative over an older in-flight HTTP response. */
export function newestBrowserPluginJob(
  previous: BrowserPluginJob | undefined,
  incoming: BrowserPluginJob,
): BrowserPluginJob {
  return previous?.id === incoming.id && previous.revision > incoming.revision ? previous : incoming;
}

export const BROWSER_PLUGIN_JOB_STORAGE_KEY = 'openwa_v2_browser_install_job';
export const BROWSER_PLUGIN_JOB_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** UI-level input guards only. The backend performs all authoritative verification. */
export function acceptableSignedBundle(file: Pick<File, 'name' | 'size'> | null, maxBytes: number): boolean {
  return !!file && Number.isSafeInteger(file.size) && file.size > 0 &&
    Number.isSafeInteger(maxBytes) && maxBytes > 0 && file.size <= maxBytes && /\.zip$/i.test(file.name);
}
export function acceptableApprovedCatalogId(id: string): boolean {
  return /^[a-z][a-z0-9-]{2,63}$/.test(id);
}
export function canCancelBrowserPluginJob(state: BrowserPluginJobState): boolean {
  return !TERMINAL_BROWSER_PLUGIN_JOB_STATES.has(state) && state !== 'publishing' && state !== 'cancel-requested';
}
export function canInspectBrowserPluginHost(state: BrowserPluginState): boolean {
  return state === 'installed' || state === 'available' || state === 'compatible';
}


/** Installed-package transaction status is independent of host-browser migration. */
export interface BrowserPluginSwitchStatus {
  phase: 'idle' | 'prepared' | 'restarting' | 'awaiting-verification' | 'verified' |
    'rollback-prepared' | 'rollback-restarting' | 'rolled-back' | 'aborted';
  operationId: string | null;
  revision: number | null;
  previousProvider?: { reference: BrowserPluginReservation & { origin: string } } | null;
  targetProvider?: { reference: BrowserPluginReservation & { origin: string } } | null;
  previouslyReadyCount: number | null;
  featureWarningCodes: string[];
  currentRuntime: { initialized: boolean; ready: boolean; errorCode?: string;
    reference: { providerId: string; version: string; artifactSha256: string } | null };
  activeReference: { providerId: string; version: string; artifactSha256: string } | null;
  activationEnabled: boolean;
  optionalFeaturePolicy: 'warn-only';
}
export interface BrowserPluginSwitchResult {
  accepted?: boolean;
  restarting?: boolean;
  operationId: string;
  featureWarningCodes?: string[];
  verified?: boolean;
  rolledBack?: boolean;
  cleared?: boolean;
  readySessions?: number;
}

type Identity = Pick<BrowserPluginReservation, 'providerId' | 'version' | 'artifactSha256'>;

/** Match the exact release, never just the browser name or semantic version. */
export function sameBrowserRelease(a: Identity | null | undefined, b: Identity | null | undefined): boolean {
  return !!a && !!b && a.providerId === b.providerId && a.version === b.version && a.artifactSha256 === b.artifactSha256;
}

export function packageFormatLabel(pkg: BrowserPluginPackage, receipt?: BrowserPluginPreflight):
  'legacyPackage' | 'standardPackage' | 'formatUnverified' {
  // Both older and newer packages can have managed-cdp/isolated-volume. Do not infer the format from those fields.
  if (!sameBrowserRelease(pkg, receipt)) return 'formatUnverified';
  return receipt?.manifestSchemaVersion === 2 ? 'legacyPackage' : receipt?.manifestSchemaVersion === 3 ? 'standardPackage' : 'formatUnverified';
}

export function maySubmitBrowserUpload(trackedJobId: string | null, job?: BrowserPluginJob): boolean {
  return !trackedJobId || (job?.id === trackedJobId && isTerminalBrowserPluginJob(job));
}

/** Only the authoritative job endpoint's structured absence permits forgetting a tracked job.
 * A generic 404, permission failure, or network error is not proof that a job is gone. */
export function browserPluginJobMissing(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { status, code } = error as Error & { status?: number; code?: string };
  return status === 404 && code === 'JOB_NOT_FOUND';
}

/** Presentation guard only; the backend always revalidates admission independently. */
export function mayActivateBrowserRelease(input: {
  enabled: boolean; pkg?: BrowserPluginPackage; preview?: BrowserPluginActivationPreview;
  status?: BrowserPluginSwitchStatus; evidenceFresh: boolean; busy: boolean;
  confirmed: boolean; acknowledged: boolean;
}): boolean {
  return input.enabled && input.evidenceFresh && !input.busy && input.confirmed && input.acknowledged &&
    input.status?.phase === 'idle' && input.status.activationEnabled &&
    input.preview?.mayActivate === true && input.preview.blockers.length === 0 &&
    sameBrowserRelease(input.pkg, input.preview);
}
