import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { browserPluginsApi, infraApi } from '../services/api';
import { queryKeys } from './queries';
import { registryUsable, referenceKey, recoveryStamp, recoveryActionAllowed, browserSaveBlocker, browserSaveStamp, type BrowserRecoveryAction, type BrowserReference } from '../types/browserRegistry';

/** Shared admin activation and recovery boundary. No fallback to historical mutation endpoints. */
export function useBrowserSwitch(isAdmin: boolean) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const inFlight = useRef(false);
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const registry = useQuery({ queryKey: queryKeys.browserRegistry, queryFn: browserPluginsApi.registry, enabled: isAdmin, retry: false });
  const status = useQuery({ queryKey: queryKeys.browserActivation, queryFn: browserPluginsApi.activationStatus,
    enabled: isAdmin, retry: false, refetchInterval: 5000, refetchIntervalInBackground: true });

  // Refresh the inventory after a journal transition, including after backend restart.
  const observed = status.isSuccess ? recoveryStamp(status.data) : undefined;
  useEffect(() => {
    if (observed === undefined) return;
    void queryClient.invalidateQueries({ queryKey: queryKeys.infraBrowsers, exact: true });
    void queryClient.invalidateQueries({ queryKey: queryKeys.browserRegistry });
  }, [observed, queryClient]);

  async function execute(operation: () => Promise<unknown>, success: string): Promise<void> {
    if (!isAdmin || inFlight.current) return;
    inFlight.current = true; setBusy(true); setError(null); setMessage(null);
    try { await operation(); setMessage(success); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally {
      void queryClient.invalidateQueries({ queryKey: queryKeys.infraBrowsers });
      void queryClient.invalidateQueries({ queryKey: queryKeys.browserPlugins });
      inFlight.current = false; setBusy(false);
    }
  }
  const activate = (reference: BrowserReference, mode: 'copy' | 'fresh', confirmedStamp: string) => execute(async () => {
    const [freshRegistry, freshStatus, inventory, capabilities, preview] = await Promise.all([registry.refetch(), status.refetch(), infraApi.getBrowsers(),
      reference.origin === 'installed-package' ? browserPluginsApi.capabilities() : Promise.resolve(undefined),
      reference.origin === 'installed-package' ? browserPluginsApi.activationPreview(reference.providerId, reference.version) : Promise.resolve(undefined)]);
    if (!freshRegistry.isSuccess || !registryUsable(freshRegistry.data) || !freshStatus.isSuccess ||
        freshStatus.data.strategy !== null || !freshRegistry.data.entries.some(e => referenceKey(e.descriptor.reference) === referenceKey(reference)))
      throw new Error(t('infrastructure.browserPlugins.phase10.stale'));
    const target = freshRegistry.data.entries.find(e => referenceKey(e.descriptor.reference) === referenceKey(reference));
    if (!target || browserSaveBlocker(target, freshStatus.data, inventory, capabilities, preview) ||
        browserSaveStamp(target, freshRegistry.data, freshStatus.data, inventory, mode, preview) !== confirmedStamp ||
        (reference.origin === 'installed-package' && mode !== 'fresh'))
      throw new Error(t('infrastructure.browserPlugins.phase10.stale'));
    return browserPluginsApi.activate(reference, mode, reference.origin === 'installed-package');
  }, t('infrastructure.browserPlugins.selection.requestAccepted'));
  const recover = (expected: string, kind: BrowserRecoveryAction, action: () => Promise<unknown>, success: string) => execute(async () => {
    const fresh = await status.refetch();
    if (!fresh.isSuccess || !recoveryActionAllowed(fresh.data, kind) || recoveryStamp(fresh.data) !== expected)
      throw new Error(t('infrastructure.browserPlugins.phase10.stale'));
    return action();
  }, success);
  return {
    busy, error, message, registry, status, activate,
    verify: (expected: string) => recover(expected, 'verify', browserPluginsApi.verifySwitch, t('infrastructure.browser.switchVerified')),
    rollback: (expected: string) => recover(expected, 'rollback', browserPluginsApi.rollbackSwitch, t('infrastructure.browser.switchRollbackRequested')),
    clear: (expected: string) => recover(expected, 'clear', browserPluginsApi.clearActivation, t('infrastructure.browserPlugins.phase10.cleared')),
    refresh: () => { void queryClient.invalidateQueries({ queryKey: queryKeys.infraBrowsers }); },
  };
}
export type BrowserSwitchController = ReturnType<typeof useBrowserSwitch>;
