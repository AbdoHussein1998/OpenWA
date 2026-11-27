import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { PackagePlus, RefreshCcw, Upload } from 'lucide-react';
import { useBrowserPluginManager } from '../../hooks/useBrowserPluginManager';
import type { BrowserSwitchController } from '../../hooks/useBrowserSwitch';
import { browserPluginsApi, type BrowserInventory } from '../../services/api';
import { queryKeys } from '../../hooks/queries';
import { acceptableSignedBundle, acceptableApprovedCatalogId, activeBrowserPluginDownload,
  canCancelBrowserPluginJob, isTerminalBrowserPluginJob, maySubmitBrowserUpload, newBrowserPluginAttemptKey,
  sameBrowserRelease } from '../../types/browserPlugins';
import { browserRecheckAllowed, browserSaveBlocker, browserSaveStamp, protectedRelease, referenceKey, registryUsable, recoveryStamp, recoveryActionAllowed, lifecycleActionAllowed, type BrowserLifecycleAction } from '../../types/browserRegistry';
import type { BrowserUploadProgress } from '../../services/browserPluginUploadTransport';
import { browserPluginErrorKind } from '../../types/browserPluginFeedback';
import { BrowserPublisherTrustSection } from './BrowserPublisherTrustSection';
import './BrowserPluginManagerSection.css';

function readableError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const { code, status, retryAfterSeconds } = error as Error & { code?: string; status?: number; retryAfterSeconds?: number };
  const reason = code && code !== error.message ? `${code}: ${error.message}` : error.message;
  return `${status ? `HTTP ${status} · ` : ''}${reason}${typeof retryAfterSeconds === 'number' && retryAfterSeconds >= 0 ? ` · Retry-After: ${retryAfterSeconds}s` : ''}`;
}

export function BrowserPluginManagerSection({ isAdmin, switching, inventory, configurationBusy }: {
  isAdmin: boolean; switching: BrowserSwitchController; inventory?: BrowserInventory; configurationBusy: boolean;
}) {
  const { t } = useTranslation();
  const p = 'infrastructure.browserPlugins.';
  const text = (key: string) => t(p + 'phase10.' + key);
  const phase7 = (key: string) => t(p + 'phase7.' + key);
  const manager = useBrowserPluginManager(isAdmin);
  const { capabilities, catalog, job, trackedJobId, selection, upload, installCatalog, cancel, activationPreview, lifecycle, recheck } = manager;
  const client = useQueryClient();
  const settings = useMutation({ mutationFn: browserPluginsApi.updateInstallationSettings,
    onSettled: () => { void client.invalidateQueries({ queryKey: queryKeys.browserPluginsCapabilities }); } });
  const [file, setFile] = useState<File | null>(null);
  const [key, setKey] = useState('');
  const [catalogChoice, setCatalogChoice] = useState<{ id: string; key: string; release: string } | null>(null);
  const [confirmation, setConfirmation] = useState('');
  const [choice, setChoice] = useState('');
  const [mode, setMode] = useState<'copy' | 'fresh'>('fresh');
  const [notice, setNotice] = useState('');
  const [progress, setProgress] = useState<BrowserUploadProgress | undefined>();
  const [uploadActive, setUploadActive] = useState(false);
  const uploadAbort = useRef<AbortController | null>(null);
  const [localBusy, setLocalBusy] = useState(false);
  const guard = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const cap = capabilities.data;
  const current = job.data;
  const terminal = !!current && isTerminalBrowserPluginJob(current);
  const maxBytes = cap?.maxUnifiedZipBytes ?? cap?.maxSignedZipBytes ?? 0;
  const busy = localBusy || upload.isPending || installCatalog.isPending || cancel.isPending || lifecycle.isPending || recheck.isPending || settings.isPending || switching.busy;
  const slot = maySubmitBrowserUpload(trackedJobId, current) && (!trackedJobId || (!job.isError && current?.state !== 'recovery-required'));
  const automatic = cap?.automaticInstallationReadiness === true;
  const intake = capabilities.isSuccess && automatic && cap?.installationEnabled === true && slot && !busy;
  const canUpload = intake && cap?.unifiedUploadEnabled === true && !cap.unifiedUploadPlatformBlocker && acceptableSignedBundle(file, maxBytes) && !uploadActive;
  const showUploadRetry = !busy && !uploadActive && (capabilities.isError || (!!file && !canUpload && (!slot || !automatic || !cap?.installationEnabled || !cap?.unifiedUploadEnabled)));
  const uploadPercent = progress?.total ? Math.floor(100 * progress.loaded / progress.total) : undefined;
  const canResumeInstallation = capabilities.isSuccess && cap?.installationSettings?.deploymentAllowsInstallation === true &&
    cap.installationSettings.installationRequested === false && cap.installationEnabled === false && !cap.unifiedUploadPlatformBlocker;
  const snapshot = switching.registry.data;
  const registryOk = switching.registry.isSuccess && registryUsable(snapshot);
  const status = switching.status.isSuccess ? switching.status.data : undefined;
  const phase = status?.strategy === 'managed-cdp' ? status.managed.phase : status?.strategy === 'chromium-direct' ? status.direct.phase : 'idle';
  const recoveryKey = status ? recoveryStamp(status) : '';
  const entries = snapshot?.entries ?? [];
  const selected = selection && entries.find(e => e.descriptor.reference.origin === 'installed-package' && sameBrowserRelease(selection, e.descriptor.reference));
  const ref = selected?.descriptor.reference;
  const preview = activationPreview.isSuccess && !activationPreview.isFetching && ref?.origin === 'installed-package' && sameBrowserRelease(ref, activationPreview.data) ? activationPreview.data : undefined;
  const rechecked = registryOk && ref?.origin === 'installed-package' && sameBrowserRelease(ref, recheck.data) ? recheck.data : undefined;
  const protectedVersion = !status || !ref || protectedRelease(ref, status);
  const canManage = (action: BrowserLifecycleAction) => capabilities.isSuccess && registryOk && !busy && lifecycleActionAllowed(action, selected || undefined, status, cap);
  const download = activeBrowserPluginDownload(current);
  const active = status?.managed.activeReference;
  const loaded = status?.managed.currentRuntime.reference;
  const running = inventory?.selection.running.type;
  const activeEntry = entries.find(entry => {
    const r = entry.descriptor.reference;
    return active ? r.origin === 'installed-package' && sameBrowserRelease(r, active) :
      r.origin === 'built-in' && !loaded && r.providerId === running;
  });
  const runningEntry = loaded ? entries.find(entry => entry.descriptor.reference.origin === 'installed-package' && sameBrowserRelease(entry.descriptor.reference, loaded)) : !active ? entries.find(entry => entry.descriptor.reference.origin === 'built-in' && entry.descriptor.reference.providerId === running) : undefined;
  const currentName = !status ? text('unknown') : runningEntry?.descriptor.displayName ?? loaded?.providerId ?? (active ? text('unknown') : inventory?.drivers.find(driver => driver.type === running)?.displayName ?? running ?? text('unknown'));
  const chosen = entries.find(entry => referenceKey(entry.descriptor.reference) === (choice || (activeEntry ? referenceKey(activeEntry.descriptor.reference) : '')));
  const chosenRef = chosen?.descriptor.reference;
  const chosenPreview = chosenRef?.origin === 'installed-package' && ref && referenceKey(chosenRef) === referenceKey(ref) ? preview : undefined;
  const saveMode = chosenRef?.origin === 'installed-package' ? 'fresh' : mode;
  const blocker = browserSaveBlocker(chosen, status, inventory, capabilities.isSuccess ? cap : undefined, chosenPreview);
  const activationKey = chosen && registryOk && status && inventory && !blocker ? browserSaveStamp(chosen, snapshot, status, inventory, saveMode, chosenPreview) : '';
  const canActivate = !!activationKey && !busy && !configurationBusy && slot && confirmation === activationKey;
  const selectText = (key: string) => t(p + 'selection.' + key);
  const catalogEntry = catalogChoice && catalog.data?.find(e => e.catalogId === catalogChoice.id && JSON.stringify(e.package) === catalogChoice.release);
  async function run(action: () => Promise<unknown>, uploadAction = false) {
    if (guard.current) return;
    guard.current = true; setLocalBusy(true); setNotice('');
    try { await action(); } catch (error) {
      const kind = uploadAction ? browserPluginErrorKind(error) : undefined;
      setNotice(kind ? `${phase7(kind)} (${readableError(error)})` : readableError(error));
    }
    finally { guard.current = false; setLocalBusy(false); }
  }
  function refresh() { manager.refresh(); if (trackedJobId) void job.refetch(); }
  if (!isAdmin) return null;
  return <section id="browser-plugins" data-testid="browser-plugin-manager" className="infra-card browser-plugin-manager" aria-labelledby="browser-plugin-heading">
    <header className="browser-plugin-manager-header">
      <h2 id="browser-plugin-heading"><PackagePlus size={17} aria-hidden="true" /> {selectText('compactTitle')}</h2>
    </header>
    <div className="browser-current" data-testid="browser-current">
      <span>{selectText('currentBrowser')}</span><strong>{currentName}</strong>
    </div>
    {notice && <p role="alert" className="browser-plugin-manager-error">{notice}</p>}
    <div className="browser-install-area">
      {capabilities.isError && <p role="alert">{t(p + 'apiUnavailable')}</p>}
      <input ref={fileInput} id="browser-plugin-bundle" type="file" accept=".zip,application/zip" hidden
        aria-label={selectText('uploadZip')}
        disabled={busy} onChange={e => { const picked = e.target.files?.[0]; if (!picked) return; setFile(picked); setKey(newBrowserPluginAttemptKey()); setNotice(''); setProgress(undefined); upload.reset(); void capabilities.refetch(); if (trackedJobId) void job.refetch(); }} />
      <div className="browser-install-actions">
        <button type="button" className="btn-secondary btn-sm browser-plugin-upload-button" aria-controls="browser-plugin-bundle"
          disabled={busy} onClick={() => { if (fileInput.current) { fileInput.current.value = ''; fileInput.current.click(); } }}>
          <Upload size={15} aria-hidden="true" /> {selectText('uploadZip')}
        </button>
        <button type="button" className="btn-primary btn-sm browser-plugin-primary" disabled={!canUpload} aria-describedby="browser-plugin-upload-status" onClick={() => {
          if (!file || !canUpload) return;
          void run(async () => {
            const controller = new AbortController(); uploadAbort.current = controller; setUploadActive(true); setProgress(undefined);
            try {
              await upload.mutateAsync({ file, key, options: { signal: controller.signal, onProgress: setProgress } });
              setFile(null); setKey(''); if (fileInput.current) fileInput.current.value = '';
            } finally { uploadAbort.current = null; setUploadActive(false); setProgress(undefined); }
          }, true);
        }}>{uploadActive || upload.isPending ? phase7('uploading') : text('install')}</button>
      </div>
      {file && <div className="browser-plugin-selected-file"><span className="browser-plugin-manager-filename">{file.name} · {(file.size / 1048576).toFixed(2)} MiB</span><button type="button" className="btn-secondary btn-sm" disabled={busy} onClick={() => { setFile(null); setKey(''); if (fileInput.current) fileInput.current.value = ''; }}>{t(p + 'removeSelectedFile')}</button></div>}
      <div id="browser-plugin-upload-status" role="status">
        {capabilities.isLoading ? t(p + 'loading') : capabilities.isError ? '' : !automatic ? text('upgrade') : cap?.unifiedUploadPlatformBlocker ? `${t(p + 'uploadHostBlocked')} · ${cap.unifiedUploadPlatformBlocker}` : !cap?.installationEnabled ? t(p + 'installDisabled') : !cap?.unifiedUploadEnabled ? t(p + 'uploadHostBlocked') : !slot ? t(p + 'jobTracked') : file && !acceptableSignedBundle(file, maxBytes) ? t(p + 'invalidBundle', { size: maxBytes / 1048576 }) : file && busy && !uploadActive ? t(p + 'installationBusy') : ''}
      </div>
      {showUploadRetry &&
        <button type="button" className="btn-secondary btn-sm" onClick={refresh}><RefreshCcw size={14} aria-hidden="true" /> {t(p + 'refresh')}</button>}
      {canResumeInstallation && <button type="button" className="btn-secondary btn-sm" disabled={busy}
        onClick={() => { if (window.confirm(t(p + 'settingsConfirm'))) void run(() => settings.mutateAsync(true)); }}>{t(p + 'settingsResume')}</button>}
      {(uploadActive || upload.isPending) && <div className="browser-plugin-upload-progress" role="status">
        <span className="browser-progress-label">{uploadPercent === 100 ? phase7('awaitingJob') : phase7('uploading')}{uploadPercent !== undefined && <strong>{uploadPercent}%</strong>}</span>
        <progress aria-label={phase7('uploading')} max={progress?.total ?? 1} value={progress?.total ? progress.loaded : undefined} />
        {progress && <small>{(progress.loaded / 1048576).toFixed(2)} MiB{progress.total ? ` / ${(progress.total / 1048576).toFixed(2)} MiB` : ''}</small>}
        <button type="button" className="btn-secondary btn-sm" onClick={() => uploadAbort.current?.abort()}>{phase7('stopUpload')}</button>
      </div>}
    </div>
    {trackedJobId && <div className="browser-plugin-job-card" aria-live="polite">
      {job.isError ? <><p role="alert">{t(p + 'jobUnavailable')}</p><button type="button" className="btn-secondary btn-sm" onClick={() => void job.refetch()}>{t('common.retry')}</button></> : !current ? <p>{t(p + 'loadingJob')}</p> : <>
        <strong>{current.package.providerId} v{current.package.version}</strong>
        <small>{current.state} · {current.progressPercent}%</small>
        <progress aria-label={t(p + 'progress')} value={current.progressPercent} max={100} />
        {download && <p>{t(p + 'artifactProgress', { artifact: download.artifactId, attempt: download.attempt })}: {download.bytesReceived.toLocaleString()} {download.totalBytes ? `/ ${download.totalBytes.toLocaleString()}` : ''} B</p>}
        {terminal && <p role="status">{current.state === 'blocked' ? text('blocked') : current.state === 'recovery-required' ? text('recovery') : current.state === 'complete' || current.state === 'ready' ? text('finished') : text('ended')}</p>}
        {(current.failureCode || current.readiness?.blockers[0]) && <small role="alert">{current.failureCode || current.readiness?.blockers[0]}</small>}
        {current.readiness && <details><summary>{t(p + 'compatibility')}</summary>
          <p>{text('networkUnknown')} · {current.readiness.declaredProxyMode}</p><ul>{current.readiness.blockers.filter(code => code !== (current.failureCode || current.readiness?.blockers[0])).map(code => <li key={code}>{code}</li>)}</ul></details>}
        {!terminal && canCancelBrowserPluginJob(current.state) && <button type="button" className="btn-secondary btn-sm" disabled={busy} onClick={() => void run(() => cancel.mutateAsync(current.id))}>{t(p + 'cancelJob')}</button>}
        {terminal && current.state !== 'recovery-required' && <button type="button" className="btn-secondary btn-sm" disabled={busy} onClick={manager.clearTrackedJob}>{t(p + 'dismissJob')}</button>}
      </>}
    </div>}
        {status && status.strategy !== null && <div className="browser-plugin-manager-details">
          <p className="muted-hint">{text('recoverHint')}</p>
          {['prepared', 'rollback-prepared'].includes(phase) && <p role="alert">{text('interruptedSwitch')}</p>}
          <dl className="browser-plugin-manager-compact">
            <div><dt>{text('previous')}</dt><dd>{status.strategy === 'managed-cdp' ? status.managed.previousProvider ? `${status.managed.previousProvider.reference.providerId} ${status.managed.previousProvider.reference.version}` : '—' : status.direct.previous?.type ?? '—'}</dd></div>
            <div><dt>{text('target')}</dt><dd>{status.strategy === 'managed-cdp' ? status.managed.targetProvider ? `${status.managed.targetProvider.reference.providerId} ${status.managed.targetProvider.reference.version}` : '—' : status.direct.target?.type ?? '—'}</dd></div>
          </dl>
          {status.strategy === 'managed-cdp' && status.managed.featureWarningCodes.length > 0 && <ul>{status.managed.featureWarningCodes.map(code => <li key={code}>{code}</li>)}</ul>}
          {status.automaticVerificationPendingReason && <p role="status">{selectText('verificationPending')}: {status.automaticVerificationPendingReason}</p>}
          <details><summary>{selectText('recoveryControls')}</summary>
          <label className="browser-plugin-manager-check"><input type="checkbox" checked={confirmation === recoveryKey} disabled={busy}
            onChange={e => setConfirmation(e.target.checked ? recoveryKey : '')} /> {t(p + 'maintenanceConfirmation')}</label>
          <div className="browser-plugin-manager-details-actions">
            {recoveryActionAllowed(status, 'verify') && <button type="button" className="btn-secondary btn-sm" disabled={busy || confirmation !== recoveryKey}
              onClick={() => { setConfirmation(''); void switching.verify(recoveryKey); }}>{t(p + (phase === 'rollback-restarting' ? 'verifyRollback' : 'verifyActivation'))}</button>}
            {recoveryActionAllowed(status, 'rollback') && <button type="button" className="btn-secondary btn-sm" disabled={busy || confirmation !== recoveryKey}
              onClick={() => { setConfirmation(''); void switching.rollback(recoveryKey); }}>{t(p + 'rollbackActivation')}</button>}
            {recoveryActionAllowed(status, 'clear') && <button type="button" className="btn-secondary btn-sm" disabled={busy || confirmation !== recoveryKey}
              onClick={() => { if (window.confirm(t(p + 'clearConfirmation'))) { setConfirmation(''); void switching.clear(recoveryKey); } }}>{t(p + 'clearJournal')}</button>}
          </div></details>
        </div>}
      {switching.error && <p role="alert" className="browser-plugin-manager-error">{switching.error}</p>}
      {switching.message && <p role="status">{switching.message}</p>}
      {status?.managed.currentRuntime.errorCode && <small role="alert">{status.managed.currentRuntime.errorCode}</small>}
    <div className="browser-selection-area">
      <h3 id="browser-selection-heading">{selectText('title')}</h3>
      {!registryOk && <p role="alert">{text('stale')} {snapshot?.packageCatalogError}</p>}
      {registryOk && <div role="group" aria-labelledby="browser-selection-heading">{entries.filter(entry => entry.descriptor.reference.origin !== 'legacy-v1-manifest').map(entry => {
        const r = entry.descriptor.reference;
        const isActive = !!status && ['idle', 'verified', 'rolled-back', 'aborted'].includes(phase) && runningEntry === entry && activeEntry === entry;
        const selectedForSave = !!chosenRef && referenceKey(chosenRef) === referenceKey(r);
        // Selection is local; the Save policy and backend enforce activation eligibility.
        const readinessPassed = r.origin !== 'legacy-v1-manifest' && entry.readiness !== 'blocked' && (r.origin === 'built-in' || (entry.packageState === 'compatible' && entry.reportStatus !== 'blocked' && entry.reportStatus !== 'stale' && entry.securityReadiness !== false));
        return <div key={referenceKey(r)} className="browser-registry-row">
          <div><label className="browser-choice"><input type="radio" name="browser-runtime-choice" checked={selectedForSave}
            disabled={busy}
            onChange={() => { setChoice(referenceKey(r)); setConfirmation(''); setNotice(''); manager.setSelection(r.origin === 'installed-package' ? r : null); recheck.reset(); }} />
            <span><strong>{entry.descriptor.displayName}</strong>{r.origin === 'installed-package' && <small> {r.version}</small>}{isActive && <small> · {selectText('activeLabel')}</small>}</span></label>
            {!readinessPassed && <small className="browser-unavailable">{selectText('notEligible')}{entry.reasonCode ? ` · ${entry.reasonCode}` : ''}</small>}</div>
        </div>;
      })}</div>}
      {chosenRef?.origin === 'installed-package' && activationPreview.isFetching && <small role="status">{t(p + 'previewLoading')}</small>}
      {chosenRef?.origin === 'installed-package' && activationPreview.isError && <small role="alert">{text('previewUnavailable')}</small>}
      {chosenPreview && (chosenPreview.blockers.length > 0 || chosenPreview.warnings.length > 0) && <ul className="browser-selection-findings">{chosenPreview.blockers.map(code => <li key={code}>{code}</li>)}{chosenPreview.warnings.map(w => <li key={w.code + w.checkId}>{w.code}: {w.consequence}</li>)}</ul>}
      {chosenRef?.origin === 'built-in' && !blocker && <label>{t('infrastructure.browser.migrationMode')}
        <select value={mode} disabled={busy} onChange={e => { setMode(e.target.value === 'copy' ? 'copy' : 'fresh'); setConfirmation(''); }}>
          <option value="fresh">{t('infrastructure.browser.modeFresh')}</option><option value="copy">{t('infrastructure.browser.modeCopy')}</option>
        </select></label>}
      {chosenRef?.origin === 'installed-package' && capabilities.isSuccess && (cap?.versionedActivationEnabled !== true || status?.managed.activationEnabled === false) && <small role="status">{selectText('backendActivationDisabled')}</small>}
      {blocker && blocker !== 'unchanged' && <p className="muted-hint" role="status">{selectText(blocker)}</p>}
      {configurationBusy && <p className="muted-hint">{selectText('configurationBusy')}</p>}
      {activationKey && <label className="browser-plugin-manager-check"><input type="checkbox" checked={confirmation === activationKey} disabled={busy}
        onChange={e => setConfirmation(e.target.checked ? activationKey : '')} />
        <span>{t(p + 'maintenanceConfirmation')} {chosenRef?.origin === 'installed-package' && selectText('freshProfile')} {chosenRef?.origin === 'installed-package' ? t(p + 'warningAcknowledgement') : ''}</span></label>}
      <button type="button" className="btn-primary btn-sm" disabled={!canActivate} onClick={() => {
        if (!chosenRef || !canActivate) return;
        setConfirmation(''); void run(() => switching.activate(chosenRef, saveMode, activationKey));
      }}>{selectText('save')}</button>
    </div>
    <details id="browser-plugin-advanced" className="browser-plugin-advanced">
      <summary>{t(p + 'advancedInstallation')}</summary>
      <button className="btn-secondary btn-sm" type="button" disabled={busy} onClick={refresh}><RefreshCcw size={14} aria-hidden="true" /> {t(p + 'refresh')}</button>
      {capabilities.isSuccess && cap?.v3Runtime && <details className="browser-plugin-runtime-diagnostics">
        <summary>{phase7('runtimeDiagnostics')}</summary>
        <p>{cap.v3Runtime.platform} / {cap.v3Runtime.architecture} · cgroup: {cap.v3Runtime.cgroupMount}</p>
        {cap.v3Runtime.blockers.length > 0 && <ul>{cap.v3Runtime.blockers.map(code => <li key={code}>{code}</li>)}</ul>}
        {!cap.v3Runtime.productionLauncherAvailable && <p>{phase7('runtimeNotIntegrated')}</p>}
      </details>}
      {capabilities.isSuccess && maxBytes > 0 && <small className="muted-hint">{phase7('maxZip')}: {(maxBytes / 1048576).toLocaleString()} MiB{cap?.unifiedUploadSlots ? ` · ${phase7('uploadSlots')}: ${cap.unifiedUploadSlots}` : ''}</small>}
      {registryOk && entries.filter(entry => entry.descriptor.reference.origin === 'legacy-v1-manifest').map(entry => <p key={referenceKey(entry.descriptor.reference)}>{entry.descriptor.displayName} · {t(p + 'legacyPackage')}</p>)}
      {registryOk && entries.filter(entry => entry.descriptor.reference.origin === 'installed-package').map(entry => {
        const r = entry.descriptor.reference;
        if (r.origin !== 'installed-package') return null;
        return <div className="browser-registry-row" key={referenceKey(r)}><span>{entry.descriptor.displayName} {r.version}</span><button type="button" className="btn-secondary btn-sm" aria-pressed={!!ref && referenceKey(ref) === referenceKey(r)} disabled={busy}
          onClick={() => { setChoice(''); manager.setSelection(r); recheck.reset(); setConfirmation(''); setNotice(''); }}>{text('manage')}</button></div>;
      })}
      {ref?.origin === 'installed-package' && selected && registryOk && <div className="browser-plugin-manager-details">
        <strong>{ref.providerId} v{ref.version}</strong><small className="browser-plugin-manager-hash">SHA-256: {ref.artifactSha256}</small>
        <p className="muted-hint">{text('networkUnknown')}</p>
        {activationPreview.isFetching && <p role="status">{t(p + 'loading')}</p>}
        {activationPreview.isError && <p role="alert">{text('previewUnavailable')}</p>}
        {preview && <><p>{t(p + 'compatibility')}: {preview.compatibilityStatus}</p><ul>{preview.blockers.map(code => <li key={code}>{code}</li>)}{preview.warnings.map(w => <li key={w.code + w.checkId}>{w.code}: {w.consequence}</li>)}</ul></>}
        {rechecked && <div className="browser-plugin-manager-details" role="status">
          <strong>{phase7('staticRecheck')}</strong><small>{rechecked.checkedAt} · {rechecked.state}</small>
          <p>{phase7('staticRecheckHint')}</p>
          <ul>{rechecked.readiness.blockers.map(code => <li key={code}>{code}</li>)}</ul>
        </div>}
        {protectedVersion && <p>{text('protected')}</p>}
        <div className="browser-plugin-manager-details-actions">
          {browserRecheckAllowed(selected || undefined, cap) && <button className="btn-secondary btn-sm" type="button" disabled={busy || !capabilities.isSuccess || !registryOk}
            onClick={() => { recheck.reset(); void run(() => recheck.mutateAsync(ref)); }}>{phase7('recheck')}</button>}
          {(['installed', 'available', 'compatible', 'failed', 'quarantined'] as string[]).includes(selected.packageState ?? '') && <button className="btn-secondary btn-sm" type="button" disabled={!canManage('disable')} onClick={() => { if (window.confirm(text('disableConfirm'))) void run(() => lifecycle.mutateAsync({ action: 'disable', release: ref })); }}>{text('disable')}</button>}
          {selected.packageState === 'disabled' && cap?.enablePackageEnabled === true && <button className="btn-secondary btn-sm" type="button" disabled={!canManage('enable')} onClick={() => { if (window.confirm(text('enableConfirm'))) void run(async () => { await lifecycle.mutateAsync({ action: 'enable', release: ref }); setConfirmation(''); }); }}>{text('enable')}</button>}
          {['installed', 'available', 'compatible', 'failed', 'quarantined', 'disabled'].includes(selected.packageState ?? '') && <button className="btn-secondary btn-sm" type="button" disabled={!canManage('remove')} onClick={() => { if (window.confirm(text('removeConfirm'))) void run(() => lifecycle.mutateAsync({ action: 'remove', release: ref })); }}>{text('remove')}</button>}
          {['failed', 'quarantined', 'disabled', 'removal-pending'].includes(selected.packageState ?? '') && cap?.failedStagingCleanupEnabled && <button className="btn-secondary btn-sm" type="button" disabled={!canManage('cleanup')} onClick={() => { if (window.confirm(text('cleanupConfirm'))) void run(() => lifecycle.mutateAsync({ action: 'cleanup', release: ref })); }}>{text('cleanup')}</button>}
        </div>
        {selected.packageState === 'installed' && <p className="muted-hint">{text('enabledNeedsVerification')}</p>}
        {selected.packageState === 'removal-pending' && <p>{text('removalPending')}</p>}
      </div>}

      {cap?.installationSettings && !canResumeInstallation && <><p>{t(p + 'settingsDescription')}</p><button type="button" className="btn-secondary btn-sm" disabled={busy || !cap.installationSettings.deploymentAllowsInstallation}
        onClick={() => { if (window.confirm(t(p + 'settingsConfirm'))) void run(() => settings.mutateAsync(!cap.installationSettings!.installationRequested)); }}>{t(p + (cap.installationSettings.installationRequested ? 'settingsPause' : 'settingsResume'))}</button></>}
      {cap?.catalogInstallEnabled && <><label htmlFor="browser-approved-catalog">{t(p + 'catalogTitle')}</label><select id="browser-approved-catalog" value={catalogChoice?.id ?? ''} disabled={busy || !slot} onChange={e => { const item = catalog.data?.find(item => item.catalogId === e.target.value); setCatalogChoice(item ? { id: item.catalogId, key: newBrowserPluginAttemptKey(), release: JSON.stringify(item.package) } : null); }}>
        <option value="">{t(p + 'catalogSelect')}</option>{catalog.data?.map(item => <option key={item.catalogId} value={item.catalogId}>{item.package.providerId} v{item.package.version}</option>)}</select>
        <button type="button" className="btn-secondary btn-sm" disabled={!intake || !catalog.isSuccess || !catalogEntry || !acceptableApprovedCatalogId(catalogEntry.catalogId)} onClick={() => { if (catalogChoice && catalogEntry) void run(async () => { await installCatalog.mutateAsync({ catalogId: catalogChoice.id, key: catalogChoice.key }); setCatalogChoice(null); }); }}>{t(p + 'catalogInstall')}</button></>}
      {capabilities.isSuccess && <BrowserPublisherTrustSection enrollmentEnabled={cap?.installationEnabled === true && !busy} mutationLocked={busy} />}
    </details>
  </section>;
}
