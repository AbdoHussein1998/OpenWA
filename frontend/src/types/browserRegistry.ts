import type { BrowserPluginState, BrowserPluginSwitchStatus, BrowserPluginActivationPreview, BrowserPluginCapabilities } from './browserPlugins';
import type { BrowserInventory, BrowserSwitchStatus } from '../services/api';

export type BrowserReference =
  | { origin: 'built-in' | 'legacy-v1-manifest'; providerId: string; version: string; artifactSha256?: never }
  | { origin: 'installed-package'; providerId: string; version: string; artifactSha256: string };
export interface BrowserRegistryEntry {
  descriptor: { reference: BrowserReference; displayName: string; runtimeKind: string; profileKind: string };
  readiness: 'host-check-required' | 'verification-required' | 'recorded-evidence' | 'blocked';
  verifiedNetworkSupport: 'unknown';
  packageState?: BrowserPluginState;
  reportStatus?: string;
  reasonCode?: string;
  securityReadiness?: boolean;
  expiresAt?: string;
}
export interface BrowserRegistrySnapshot {
  generation: number; entries: BrowserRegistryEntry[]; stale: boolean; packageCatalogError?: string;
}
export interface UnifiedBrowserActivationStatus {
  automaticVerificationPendingReason?: string;
  strategy: 'chromium-direct' | 'managed-cdp' | null;
  direct: BrowserSwitchStatus;
  managed: BrowserPluginSwitchStatus;
}
export function referenceKey(ref: BrowserReference): string {
  return JSON.stringify([ref.origin, ref.providerId, ref.version, ref.artifactSha256 ?? null]);
}
export function registryUsable(snapshot?: BrowserRegistrySnapshot): snapshot is BrowserRegistrySnapshot {
  return !!snapshot && snapshot.stale === false && !snapshot.packageCatalogError;
}
export function installedActivationAllowed(entry: BrowserRegistryEntry | undefined, preview: BrowserPluginActivationPreview | undefined): boolean {
  const ref = entry?.descriptor.reference;
  return ref?.origin === 'installed-package' && entry?.packageState === 'compatible' && entry?.readiness !== 'blocked' && entry?.reportStatus !== 'stale' && entry?.reportStatus !== 'blocked' && entry?.securityReadiness !== false &&
    entry?.descriptor.runtimeKind === 'managed-cdp' && entry.descriptor.profileKind === 'isolated-volume' &&
    !!preview && preview.hostRunnable === true && preview.providerId === ref.providerId && preview.version === ref.version &&
    preview.artifactSha256 === ref.artifactSha256 && preview.mayActivate === true && preview.blockers.length === 0 &&
    ['ready', 'ready-with-warnings'].includes(preview.compatibilityStatus);
}
export function protectedRelease(ref: BrowserReference, status: UnifiedBrowserActivationStatus): boolean {
  if (ref.origin !== 'installed-package') return true;
  const matches = (other?: { providerId: string; version: string; artifactSha256: string } | null) =>
    other?.providerId === ref.providerId && other.version === ref.version && other.artifactSha256 === ref.artifactSha256;
  return matches(status.managed.activeReference) || matches(status.managed.currentRuntime.reference) ||
    matches(status.managed.previousProvider?.reference) || matches(status.managed.targetProvider?.reference);
}

/** Confirmation is scoped to the journal actually displayed to the administrator. */
export function recoveryStamp(status: UnifiedBrowserActivationStatus): string {
  if (status.strategy === 'managed-cdp') return JSON.stringify([status.strategy, status.managed.operationId, status.managed.revision, status.managed.phase]);
  if (status.strategy === 'chromium-direct') return JSON.stringify([status.strategy, status.direct.operationId, status.direct.phase]);
  return 'idle';
}

/** Generic restart cannot bypass a managed selection or unresolved direct journal. */
export function genericBrowserRestartBlocked(status?: UnifiedBrowserActivationStatus): boolean {
  return !status || status.strategy === 'managed-cdp' || !!status.managed.activeReference ||
    (status.strategy === 'chromium-direct' && !['verified', 'rolled-back'].includes(status.direct.phase));
}

export type BrowserRecoveryAction = 'verify' | 'rollback' | 'clear';
export function recoveryActionAllowed(status: UnifiedBrowserActivationStatus | undefined, action: BrowserRecoveryAction): boolean {
  if (!status || !status.strategy) return false;
  const journal = status.strategy === 'managed-cdp' ? status.managed : status.direct;
  if (!journal.operationId) return false;
  const phase = journal.phase;
  if (action === 'verify') return phase === 'awaiting-verification' || phase === 'rollback-restarting' ||
    (status.strategy === 'managed-cdp' && phase === 'restarting');
  if (action === 'rollback') return ['prepared', 'rollback-prepared', 'restarting', 'awaiting-verification', 'verified'].includes(phase);
  return phase === 'verified' || phase === 'rolled-back' || (status.strategy === 'managed-cdp' && phase === 'aborted');
}

export type BrowserLifecycleAction = 'disable' | 'enable' | 'remove' | 'cleanup';
/** Advisory UI guard; the backend independently checks leases, signed artifacts and eligibility. */
export function lifecycleActionAllowed(action: BrowserLifecycleAction, entry: BrowserRegistryEntry | undefined,
  status: UnifiedBrowserActivationStatus | undefined, capabilities: BrowserPluginCapabilities | undefined): boolean {
  if (!entry || !status || status.strategy !== null || status.direct.phase !== 'idle' || status.managed.phase !== 'idle' ||
      !capabilities || protectedRelease(entry.descriptor.reference, status)) return false;
  const ref = entry.descriptor.reference;
  if (ref.origin !== 'installed-package' || !/^[a-f0-9]{64}$/.test(ref.artifactSha256)) return false;
  const state = entry.packageState ?? '';
  if (action === 'enable') return capabilities.enablePackageEnabled === true && state === 'disabled';
  if (action === 'cleanup') return capabilities.failedStagingCleanupEnabled === true && ['failed', 'quarantined', 'disabled', 'removal-pending'].includes(state);
  if (capabilities.disableOrRemoveEnabled !== true) return false;
  return ['installed', 'available', 'compatible', 'failed', 'quarantined', ...(action === 'remove' ? ['disabled'] : [])].includes(state);
}

/** Static recheck can inspect an installed release, but is not activation approval. */
export function browserRecheckAllowed(entry: BrowserRegistryEntry | undefined, capabilities: BrowserPluginCapabilities | undefined): boolean {
  const ref = entry?.descriptor.reference;
  return !!capabilities?.v3Runtime && ref?.origin === 'installed-package' && /^[a-f0-9]{64}$/.test(ref.artifactSha256) &&
    ['installed', 'available', 'compatible'].includes(entry?.packageState ?? '');
}

/** UI advisory policy matching the current unified backend; never stage or activate implicitly. */
export function browserSaveBlocker(entry: BrowserRegistryEntry | undefined, status: UnifiedBrowserActivationStatus | undefined,
  inventory: BrowserInventory | undefined, capabilities: BrowserPluginCapabilities | undefined,
  preview: BrowserPluginActivationPreview | undefined): string | undefined {
  if (!entry || !status || !inventory) return 'statusUnavailable';
  if (status.strategy !== null || status.direct.phase !== 'idle' || status.managed.phase !== 'idle') return 'journalPending';
  const ref = entry.descriptor.reference;
  const selection = inventory.selection;
  if (ref.origin === 'built-in') {
    if (status.managed.activeReference || status.managed.currentRuntime.reference) return 'reverseUnsupported';
    if (!selection.pendingRestart && selection.running.type === ref.providerId) return 'unchanged';
    if (selection.blockedByPluginOverride || selection.envPinned.length) return 'configurationLocked';
    if (entry.readiness === 'blocked' || entry.descriptor.runtimeKind !== 'chromium-direct' ||
        !inventory.drivers.some(d => d.source === 'built-in' && d.type === ref.providerId && d.available)) return 'notEligible';
    if (!selection.pendingRestart || selection.configured.type !== ref.providerId) return 'stagingRequired';
    return undefined;
  }
  if (ref.origin !== 'installed-package') return 'notEligible';
  if (status.managed.activeReference && status.managed.currentRuntime.reference && status.managed.currentRuntime.ready &&
      referenceKey({ origin: 'installed-package', ...status.managed.activeReference }) === referenceKey(ref) &&
      referenceKey({ origin: 'installed-package', ...status.managed.currentRuntime.reference }) === referenceKey(ref)) return 'unchanged';
  if (protectedRelease(ref, status)) return 'protectedRelease';
  if (selection.pendingRestart || selection.blockedByPluginOverride) return 'configurationLocked';
  if (capabilities?.versionedActivationEnabled !== true || !status.managed.activationEnabled || !installedActivationAllowed(entry, preview)) return 'notEligible';
  return undefined;
}

/** Bind confirmation to what was actually shown, including staged paths and feature warnings. */
export function browserSaveStamp(entry: BrowserRegistryEntry, snapshot: BrowserRegistrySnapshot,
  status: UnifiedBrowserActivationStatus, inventory: BrowserInventory, mode: 'copy' | 'fresh', preview?: BrowserPluginActivationPreview): string {
  return JSON.stringify([referenceKey(entry.descriptor.reference), snapshot.generation, recoveryStamp(status),
    status.managed.activeReference, status.managed.currentRuntime.reference, inventory.selection, mode, preview?.warnings ?? []]);
}
