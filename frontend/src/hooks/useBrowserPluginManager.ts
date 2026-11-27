import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { browserPluginsApi } from '../services/api';
import { BROWSER_PLUGIN_JOB_ID_PATTERN, BROWSER_PLUGIN_JOB_STORAGE_KEY, isTerminalBrowserPluginJob,
  newestBrowserPluginJob, sameBrowserRelease, browserPluginJobMissing, type BrowserPluginJob } from '../types/browserPlugins';
import type { BrowserUploadOptions } from '../services/browserPluginUploadTransport';
import { queryKeys } from './queries';
import { browserRecheckAllowed, lifecycleActionAllowed, registryUsable, type BrowserLifecycleAction } from '../types/browserRegistry';

function storedJobId(): string | null {
  try { const id = sessionStorage.getItem(BROWSER_PLUGIN_JOB_STORAGE_KEY); return id && BROWSER_PLUGIN_JOB_ID_PATTERN.test(id) ? id : null; }
  catch { return null; }
}
function rememberJobId(id: string | null): void {
  try { if (id) sessionStorage.setItem(BROWSER_PLUGIN_JOB_STORAGE_KEY, id); else sessionStorage.removeItem(BROWSER_PLUGIN_JOB_STORAGE_KEY); }
  catch { /* In-memory tracking remains available. */ }
}
export type BrowserPluginVersionSelection = { providerId: string; version: string; artifactSha256: string } | null;

/** Durable backend job owns preparation and verification; this hook only submits and observes. */
export function useBrowserPluginManager(isAdmin: boolean) {
  const client = useQueryClient();
  const [trackedJobId, setTrackedJobId] = useState<string | null>(storedJobId);
  const [selection, setSelection] = useState<BrowserPluginVersionSelection>(null);
  const capabilities = useQuery({ queryKey: queryKeys.browserPluginsCapabilities, queryFn: browserPluginsApi.capabilities,
    enabled: isAdmin, retry: false, staleTime: 60_000 });
  const catalog = useQuery({ queryKey: queryKeys.browserPluginsCatalog, queryFn: browserPluginsApi.catalog,
    enabled: isAdmin && capabilities.isSuccess && capabilities.data.catalogInstallEnabled === true, retry: false });
  const job = useQuery({
    queryKey: queryKeys.browserPluginsJob(trackedJobId ?? ''),
    queryFn: async () => {
      if (!trackedJobId) throw new Error('JOB_NOT_SELECTED');
      const incoming = await browserPluginsApi.job(trackedJobId);
      if (incoming.id !== trackedJobId) throw new Error('JOB_ID_MISMATCH');
      return newestBrowserPluginJob(client.getQueryData<BrowserPluginJob>(queryKeys.browserPluginsJob(trackedJobId)), incoming);
    }, enabled: isAdmin && !!trackedJobId, retry: false,
    refetchInterval: q => q.state.status === 'error'
      ? (browserPluginJobMissing(q.state.error) ? false : 5000)
      : (q.state.data && isTerminalBrowserPluginJob(q.state.data)) ? false : 1800,
    refetchOnWindowFocus: true,
  });
  // Storage is only a pointer, not a lock. A backend-confirmed missing job must
  // not permanently prevent uploads after a data reset or job cleanup.
  useEffect(() => {
    if (!isAdmin || !trackedJobId || !job.isError || !browserPluginJobMissing(job.error)) return;
    rememberJobId(null);
    setTrackedJobId(null);
  }, [isAdmin, trackedJobId, job.isError, job.error]);
  function refresh() {
    void client.invalidateQueries({ queryKey: queryKeys.browserPluginsCapabilities });
    void client.invalidateQueries({ queryKey: queryKeys.infraBrowsers });
    void client.invalidateQueries({ queryKey: queryKeys.browserPlugins });
    void client.invalidateQueries({ queryKey: queryKeys.browserRegistry });
    void client.invalidateQueries({ queryKey: queryKeys.browserActivation });
  }
  useEffect(() => {
    if (job.data && (job.data.artifactPublished === true || isTerminalBrowserPluginJob(job.data))) {
      void client.invalidateQueries({ queryKey: queryKeys.browserRegistry });
      void client.invalidateQueries({ queryKey: queryKeys.browserPlugins });
    }
  }, [job.data?.id, job.data?.revision, job.data?.state, job.data?.artifactPublished, client]);
  function trackJob(result: BrowserPluginJob) {
    if (!BROWSER_PLUGIN_JOB_ID_PATTERN.test(result.id)) throw new Error('INVALID_JOB_ID');
    rememberJobId(result.id); setTrackedJobId(result.id);
    client.setQueryData(queryKeys.browserPluginsJob(result.id), (previous: BrowserPluginJob | undefined) => newestBrowserPluginJob(previous, result));
  }
  const upload = useMutation({ mutationFn: (input: { file: File; key: string; options?: BrowserUploadOptions }) => browserPluginsApi.installUpload(input.file, input.key, input.options), retry: false, onSuccess: trackJob });
  const installCatalog = useMutation({ mutationFn: (input: { catalogId: string; key: string }) => browserPluginsApi.installCatalog(input.catalogId, input.key), retry: false, onSuccess: trackJob });
  const cancel = useMutation({ mutationFn: (id: string) => browserPluginsApi.cancel(id), retry: false, onSuccess: trackJob });
  const activationPreview = useQuery({
    queryKey: [...queryKeys.browserPluginsActivationPreview(selection?.providerId ?? '', selection?.version ?? ''), selection?.artifactSha256 ?? ''],
    queryFn: () => browserPluginsApi.activationPreview(selection!.providerId, selection!.version),
    enabled: isAdmin && !!selection && capabilities.data?.activationPreviewEnabled === true,
    retry: false, staleTime: 0,
  });
  const recheck = useMutation({ mutationFn: async (release: NonNullable<BrowserPluginVersionSelection>) => {
    if (!isAdmin) throw new Error('ADMIN_REQUIRED');
    const [snapshot, freshCapabilities] = await Promise.all([browserPluginsApi.registry(), browserPluginsApi.capabilities()]);
    const entry = registryUsable(snapshot) ? snapshot.entries.find(e => e.descriptor.reference.origin === 'installed-package' &&
      sameBrowserRelease(e.descriptor.reference, release)) : undefined;
    if (!browserRecheckAllowed(entry, freshCapabilities)) throw new Error('BROWSER_RECHECK_STATE_CHANGED');
    const result = await browserPluginsApi.recheck(release.providerId, release.version, release.artifactSha256);
    if (!sameBrowserRelease(release, result) || result.state !== 'blocked' || result.noSessionsChanged !== true || result.activationEligible !== false ||
        result.readiness?.nativeProbe !== 'not-run' || !Array.isArray(result.readiness.blockers) || !result.readiness.blockers.every(code => typeof code === 'string'))
      throw new Error('BROWSER_RECHECK_RESPONSE_INVALID');
    return result;
  }, retry: false });
  const lifecycle = useMutation({ mutationFn: async ({ action, release }: { action: BrowserLifecycleAction; release: NonNullable<BrowserPluginVersionSelection> }) => {
    if (!isAdmin) throw new Error('ADMIN_REQUIRED');
    const [snapshot, status, freshCapabilities] = await Promise.all([
      browserPluginsApi.registry(), browserPluginsApi.activationStatus(), browserPluginsApi.capabilities(),
    ]);
    const entry = registryUsable(snapshot) ? snapshot.entries.find(e => e.descriptor.reference.origin === 'installed-package' &&
      sameBrowserRelease(e.descriptor.reference, release)) : undefined;
    if (!lifecycleActionAllowed(action, entry, status, freshCapabilities)) throw new Error('BROWSER_LIFECYCLE_STATE_CHANGED');
    const args = [release.providerId, release.version, release.artifactSha256] as const;
    if (action === 'enable') return browserPluginsApi.enableRelease(...args);
    if (action === 'disable') return browserPluginsApi.disableRelease(...args);
    if (action === 'remove') return browserPluginsApi.removeRelease(...args);
    return browserPluginsApi.cleanupStaging(...args);
  }, retry: false, onSettled: refresh });
  return { capabilities, catalog, job, trackedJobId, selection, setSelection, upload, installCatalog, cancel, activationPreview, lifecycle, recheck,
    clearTrackedJob: () => { rememberJobId(null); setTrackedJobId(null); }, refresh };
}
