import type { BrowserReference, BrowserRegistrySnapshot, UnifiedBrowserActivationStatus } from '../types/browserRegistry';
import type {
  BrowserPluginCapabilities, BrowserPluginPackage, BrowserPluginJob, BrowserPluginCatalogEntry,
  BrowserPluginPreflight, BrowserPluginCompatibility, BrowserPluginActivationPreview,
  BrowserPluginInstallResult, BrowserPluginRecheck, BrowserPublisher, BrowserPublisherKey, BrowserPluginInstallationSettings,
} from '../types/browserPlugins';

import type { BrowserUploadOptions } from './browserPluginUploadTransport';

/** Inject the established OpenWA auth-aware request helper; do not duplicate credentials or base URL logic. */
export type BrowserPluginRequester = <T>(endpoint: string, options?: RequestInit) => Promise<T>;

const versionPath = (providerId: string, version: string) =>
  `/infra/browsers/plugins/${encodeURIComponent(providerId)}/versions/${encodeURIComponent(version)}`;

/** Browser package API; new uploads use V3 and the single canonical endpoint. */
export type BrowserPluginUploader = (body: FormData, idempotencyKey: string | undefined, options: BrowserUploadOptions) => Promise<BrowserPluginInstallResult>;

export function createBrowserPluginsClient(request: BrowserPluginRequester, upload?: BrowserPluginUploader) {
  return {
    registry: () => request<BrowserRegistrySnapshot>('/infra/browsers/catalog'),
    activationStatus: () => request<UnifiedBrowserActivationStatus>('/infra/browsers/activation/status'),
    activate: (reference: BrowserReference, mode: 'copy' | 'fresh', acknowledgeFeatureWarnings: boolean) =>
      request<unknown>('/infra/browsers/activate', { method: 'POST', body: JSON.stringify({ ...reference, mode, singleNodeConfirmed: true, acknowledgeFeatureWarnings }) }),
    verifySwitch: () => request<unknown>('/infra/browsers/activation/verify', { method: 'POST' }),
    rollbackSwitch: () => request<unknown>('/infra/browsers/rollback', { method: 'POST', body: JSON.stringify({ singleNodeConfirmed: true }) }),
    clearActivation: () => request<unknown>('/infra/browsers/activation/clear-terminal', { method: 'POST', body: JSON.stringify({ singleNodeConfirmed: true }) }),
    disableRelease: (providerId: string, version: string, artifactSha256: string) =>
      request<unknown>(`/infra/browsers/plugins/${encodeURIComponent(providerId)}/${encodeURIComponent(version)}/disable`, { method: 'POST', body: JSON.stringify({ artifactSha256 }) }),
    enableRelease: (providerId: string, version: string, artifactSha256: string) =>
      request<unknown>(`/infra/browsers/plugins/${encodeURIComponent(providerId)}/${encodeURIComponent(version)}/enable`, { method: 'POST', body: JSON.stringify({ artifactSha256 }) }),
    removeRelease: (providerId: string, version: string, artifactSha256: string) =>
      request<{ physicalRemovalPending: boolean; physicalRemovalEnabled: boolean }>(`/infra/browsers/plugins/${encodeURIComponent(providerId)}/${encodeURIComponent(version)}`, { method: 'DELETE', headers: { 'X-Artifact-SHA256': artifactSha256 } }),
    cleanupStaging: (providerId: string, version: string, artifactSha256: string) =>
      request<unknown>(`/infra/browsers/plugins/${encodeURIComponent(providerId)}/${encodeURIComponent(version)}/cleanup-staging`, { method: 'POST', body: JSON.stringify({ artifactSha256 }) }),
    capabilities: () => request<BrowserPluginCapabilities>('/infra/browsers/plugins/capabilities'),
    list: () => request<BrowserPluginPackage[]>('/infra/browsers/plugins'),
    installUpload: (file: File, idempotencyKey?: string, options: BrowserUploadOptions = {}) => {
      const body = new FormData();
      body.append('file', file);
      if (upload) return upload(body, idempotencyKey, options);
      return request<BrowserPluginInstallResult>('/infra/browsers/plugins/install', {
        method: 'POST', body, ...(options.signal ? { signal: options.signal } : {}), ...(idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : {}),
      });
    },
    catalog: () => request<BrowserPluginCatalogEntry[]>('/infra/browsers/plugins/catalog'),
    installationSettings: () => request<BrowserPluginInstallationSettings>('/infra/browsers/plugins/settings'),
    updateInstallationSettings: (installationRequested: boolean) => request<BrowserPluginInstallationSettings>('/infra/browsers/plugins/settings', {
      method: 'POST', body: JSON.stringify({ installationRequested, confirmed: true }),
    }),
    addPublisherKey: (publisherId: string, key: Pick<BrowserPublisherKey, 'id' | 'spki' | 'status'>) =>
      request<BrowserPublisher[]>(`/infra/browsers/plugins/publishers/${encodeURIComponent(publisherId)}/keys`, {
        method: 'POST', body: JSON.stringify({ key, confirmed: true }),
      }),
    updatePublisherKey: (publisherId: string, keyId: string, status: 'deprecated' | 'revoked') =>
      request<BrowserPublisher[]>(`/infra/browsers/plugins/publishers/${encodeURIComponent(publisherId)}/keys/${encodeURIComponent(keyId)}/status`, {
        method: 'POST', body: JSON.stringify({ status, confirmed: true }),
      }),
    publishers: () => request<BrowserPublisher[]>('/infra/browsers/plugins/publishers'),
    enrollPublisher: (registry: unknown) => request<BrowserPublisher[]>('/infra/browsers/plugins/publishers', {
      method: 'POST', body: JSON.stringify({ registry, confirmed: true }),
    }),
    revokePublisher: (publisherId: string) => request<BrowserPublisher[]>(`/infra/browsers/plugins/publishers/${encodeURIComponent(publisherId)}/revoke`, {
      method: 'POST', body: JSON.stringify({ confirmed: true }),
    }),
    verify: (providerId: string, version: string) =>
      request<{ providerId: string; version: string; testRunId: string; state: string;
        productionWhatsAppEligible: boolean; checks: unknown[]; warnings: unknown[] }>(
        `${versionPath(providerId, version)}/verify`, { method: 'POST' }),
    installCatalog: (catalogId: string, idempotencyKey?: string) =>
      request<BrowserPluginJob>('/infra/browsers/plugins/install/catalog', {
        method: 'POST', body: JSON.stringify({ catalogId }),
        ...(idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : {}),
      }),
    job: (jobId: string) => request<BrowserPluginJob>(`/infra/browsers/plugins/jobs/${encodeURIComponent(jobId)}`),
    cancel: (jobId: string) => request<BrowserPluginJob>(`/infra/browsers/plugins/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }),
    recheck: (providerId: string, version: string, artifactSha256: string) =>
      request<BrowserPluginRecheck>(`${versionPath(providerId, version)}/recheck`, { method: 'POST', body: JSON.stringify({ artifactSha256 }) }),
    preflight: (providerId: string, version: string) => request<BrowserPluginPreflight>(`${versionPath(providerId, version)}/preflight`),
    prepare: (providerId: string, version: string) => request<BrowserPluginPreflight>(`${versionPath(providerId, version)}/prepare`, { method: 'POST' }),
    compatibility: (providerId: string, version: string) => request<BrowserPluginCompatibility>(`${versionPath(providerId, version)}/compatibility`),
    activationPreview: (providerId: string, version: string) => request<BrowserPluginActivationPreview>(`${versionPath(providerId, version)}/activation-preview`),
  };
}
