import type {
  BrowserPluginCapabilities, BrowserPluginPackage, BrowserPluginJob,
  BrowserPluginPreflight, BrowserPluginCompatibility, BrowserPluginActivationPreview,
  BrowserPluginSwitchStatus, BrowserPluginSwitchResult, BrowserPluginInstallResult, BrowserPublisher, BrowserPublisherKey, BrowserPluginInstallationSettings,
} from '../types/browserPlugins';

/** Inject the established OpenWA auth-aware request helper; do not duplicate credentials or base URL logic. */
export type BrowserPluginRequester = <T>(endpoint: string, options?: RequestInit) => Promise<T>;

const versionPath = (providerId: string, version: string) =>
  `/infra/browsers/plugins/${encodeURIComponent(providerId)}/versions/${encodeURIComponent(version)}`;

/** Browser package API; new uploads use V3 and the single canonical endpoint. */
export function createBrowserPluginsV2Client(request: BrowserPluginRequester) {
  return {
    capabilities: () => request<BrowserPluginCapabilities>('/infra/browsers/plugins/capabilities'),
    list: () => request<BrowserPluginPackage[]>('/infra/browsers/plugins'),
    installUpload: (file: File, idempotencyKey?: string) => {
      const body = new FormData();
      body.append('file', file);
      return request<BrowserPluginInstallResult>('/infra/browsers/plugins/install', {
        method: 'POST', body, ...(idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : {}),
      });
    },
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
    preflight: (providerId: string, version: string) => request<BrowserPluginPreflight>(`${versionPath(providerId, version)}/preflight`),
    prepare: (providerId: string, version: string) => request<BrowserPluginPreflight>(`${versionPath(providerId, version)}/prepare`, { method: 'POST' }),
    compatibility: (providerId: string, version: string) => request<BrowserPluginCompatibility>(`${versionPath(providerId, version)}/compatibility`),
    activationPreview: (providerId: string, version: string) => request<BrowserPluginActivationPreview>(`${versionPath(providerId, version)}/activation-preview`),
    switchStatus: () => request<BrowserPluginSwitchStatus>('/infra/browsers/plugins/switch/status'),
    activateVersion: (providerId: string, version: string, artifactSha256: string) =>
      request<BrowserPluginSwitchResult>(`/infra/browsers/plugins/switch/${encodeURIComponent(providerId)}/${encodeURIComponent(version)}/activate`, {
        method: 'POST', body: JSON.stringify({ artifactSha256, singleNodeConfirmed: true, acknowledgeFeatureWarnings: true }),
      }),
    verifyActivation: () => request<BrowserPluginSwitchResult>('/infra/browsers/plugins/switch/verify', { method: 'POST' }),
    rollbackActivation: () => request<BrowserPluginSwitchResult>('/infra/browsers/plugins/switch/rollback', {
      method: 'POST', body: JSON.stringify({ singleNodeConfirmed: true }),
    }),
    verifyRollback: () => request<BrowserPluginSwitchResult>('/infra/browsers/plugins/switch/verify-rollback', { method: 'POST' }),
    clearSwitchJournal: () => request<BrowserPluginSwitchResult>('/infra/browsers/plugins/switch/clear-terminal', {
      method: 'POST', body: JSON.stringify({ singleNodeConfirmed: true }),
    }),
  };
}
