import { useState, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Save, Loader2, AlertTriangle } from 'lucide-react';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useInfraStatusQuery, useInfraConfigQuery, useInfraBrowsersQuery, useEnginesQuery, useCurrentEngineQuery, queryKeys } from '../hooks/queries';
import { useInfraConfigForm } from '../hooks/useInfraConfigForm';
import { useConfigSave } from '../hooks/useConfigSave';
import { useBrowserPreflight, browserDraft } from '../hooks/useBrowserPreflight';
import { useBrowserSwitch } from '../hooks/useBrowserSwitch';
import { genericBrowserRestartBlocked } from '../types/browserRegistry';
import { BrowserRuntimeSection } from '../components/infrastructure/BrowserRuntimeSection';
import { BrowserPluginManagerSection } from '../components/infrastructure/BrowserPluginManagerSection';
import { OperationalLogsSection } from '../components/infrastructure/OperationalLogsSection';
import { MediaSection } from '../components/infrastructure/MediaSection';
import { useMediaSettings } from '../hooks/useMediaSettings';
import { useRole } from '../hooks/useRole';
import { useRestartFlow } from '../hooks/useRestartFlow';
import { useDataBackup } from '../hooks/useDataBackup';
import { PageHeader } from '../components/PageHeader';
import './Infrastructure.css';

import { DatabaseSection, StorageSection, RedisSection, EngineSection } from './InfrastructureSections';
import { InfrastructureRestartDialog } from './InfrastructureRestartDialog';

export function Infrastructure() {
  const { t } = useTranslation();
  const { isAdmin } = useRole();
  useDocumentTitle(t('infrastructure.title'));
  const queryClient = useQueryClient();
  const { data: infraStatus, isLoading: loading, isError: statusError, refetch: refetchInfraStatus } = useInfraStatusQuery();
  const { data: savedConfig, isError: configError, refetch: refetchInfraConfig } = useInfraConfigQuery();
  const browserQuery = useInfraBrowsersQuery();
  const browserPreflight = useBrowserPreflight();
  const browserSwitch = useBrowserSwitch(isAdmin);
  const [browserSavedNeedsSafeRestart, setBrowserSavedNeedsSafeRestart] = useState(false);
  const { data: engines = [] } = useEnginesQuery();
  const { data: currentEngineData } = useCurrentEngineQuery();
  const currentEngine = currentEngineData?.engineType ?? '';

  const configForm = useInfraConfigForm(infraStatus, savedConfig);
  const media = useMediaSettings(isAdmin ? savedConfig?.media : undefined);
  const mediaForm = useRef<HTMLFormElement>(null);
  const restartFlow = useRestartFlow();
  const dataBackup = useDataBackup();

  // Reads dbConfig/storageConfig (from configForm) plus infraStatus/savedConfig to decide whether the
  // just-saved config crosses to a different backend, then hands the restart flow everything it needs
  // to open — the one-way edge between the save and restart hooks.
  const configSave = useConfigSave({
    buildPayload: () => ({ ...configForm.buildSavePayload(), ...media.payload }),
    beforeSave: async () => {
      if (mediaForm.current && !mediaForm.current.reportValidity()) throw new Error(t('infrastructure.media.invalid'));
      // Other Infrastructure settings must remain usable on old Phase 2 backends. Never
      // write browser settings until the Phase 3 inventory and server preflight are available.
      if (!configForm.browserChangesPending) return;
      const inventory = browserQuery.data;
      if (!inventory || !isAdmin || !browserSwitch.status.isSuccess || browserSwitch.status.data.strategy !== null || browserSwitch.status.data.managed.activeReference) throw new Error(t('infrastructure.browser.unavailableApi'));
      if (inventory.selection.blockedByPluginOverride) {
        throw new Error(t('infrastructure.browser.pluginOverride'));
      }
      const pinToField: Record<string, string> = {
        browserType: 'BROWSER_TYPE',
        browserExecutablePath: 'BROWSER_EXECUTABLE_PATH',
        browserProfileBasePath: 'BROWSER_PROFILE_BASE_PATH',
      };
      for (const key of configForm.browserEditedKeys) {
        if (inventory.selection.envPinned.includes(pinToField[key])) {
          throw new Error(t('infrastructure.browser.pinned', { keys: pinToField[key] }));
        }
      }
      if (!inventory.drivers.some(driver => driver.source === 'built-in' && driver.type === configForm.engineConfig.browserType)) {
        throw new Error(t('infrastructure.browser.notRegistered'));
      }
      const checked = await browserPreflight.validate(browserDraft(configForm.engineConfig));
      if (!checked.available) throw new Error(checked.reason || t('infrastructure.browser.notDiscoveredHint'));
    },
    onSaved: profiles => {
      media.reset();
      if (configForm.browserChangesPending) setBrowserSavedNeedsSafeRestart(true);
      // Refresh the configured/running comparison after the generated env file was written.
      void queryClient.invalidateQueries({ queryKey: queryKeys.infraBrowsers });
      void queryClient.invalidateQueries({ queryKey: ['infra', 'config'] });
      // Flag a backend switch vs what's actually running so the restart modal can warn about the
      // empty-database / orphaned-media data move before it happens. A switch is: changing type;
      // flipping built-in↔external (different physical backend); OR retargeting an external Postgres
      // to a different host/port/database (also a different, empty DB). Host/port/db aren't all in
      // /status, so compare the edited form against the still-cached saved config.
      const dbExternalRetarget =
        configForm.dbConfig.type === 'postgres' &&
        !configForm.dbConfig.builtIn &&
        !!savedConfig &&
        (configForm.dbConfig.host !== savedConfig.database.host ||
          configForm.dbConfig.port !== savedConfig.database.port ||
          configForm.dbConfig.database !== savedConfig.database.database);
      const dbSwitch =
        !!infraStatus &&
        (configForm.dbConfig.type !== infraStatus.database.type ||
          (configForm.dbConfig.type === 'postgres' && configForm.dbConfig.builtIn !== infraStatus.database.builtIn) ||
          dbExternalRetarget);
      // Scope: this warns on a backend-TYPE change (local↔s3) and a built-in↔external flip — the cases
      // that point at a different store. It does NOT warn on same-backend repointing (e.g. a new S3
      // bucket/endpoint or a new local path); region/endpoint aren't on /status to compare reliably.
      const storageSwitch =
        !!infraStatus &&
        (configForm.storageConfig.type !== infraStatus.storage.type ||
          (configForm.storageConfig.type === 's3' && configForm.storageConfig.builtIn !== infraStatus.storage.builtIn));
      restartFlow.open({ profiles, dbSwitch, storageSwitch });
    },
  });

  // Fail closed if we cannot establish whether a WhatsApp browser change is waiting at boot.
  // The existing restart endpoint does not coordinate WhatsApp profile migration (Phase 5).
  const configuredBrowser = browserQuery.data?.selection.configured;
  const browserDraftUnsaved = configForm.browserChangesPending && (!configuredBrowser ||
    configuredBrowser.type !== configForm.engineConfig.browserType ||
    configuredBrowser.executablePath !== configForm.engineConfig.browserExecutablePath ||
    configuredBrowser.profileBasePath !== configForm.engineConfig.browserProfileBasePath);

  const browserRestartUnsafe =
    (infraStatus?.engine.type === 'whatsapp-web.js' || configForm.engineConfig.type === 'whatsapp-web.js') &&
    (browserSavedNeedsSafeRestart || !browserQuery.data || browserQuery.data.selection.pendingRestart ||
      browserQuery.data.selection.blockedByPluginOverride ||
      (isAdmin && genericBrowserRestartBlocked(browserSwitch.status.isSuccess ? browserSwitch.status.data : undefined)));

  // Keep the existing form hook informed of live Redis connectivity. Status badges and
  // queue counts read infraStatus directly rather than mirroring it into presentation state.
  useEffect(() => {
    if (!infraStatus) return;
    configForm.setRedisConnected(infraStatus.redis.connected);
    // configForm is a fresh object every render; only infraStatus identity should re-arm this effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [infraStatus]);

  // After a controlled restart, the API may temporarily be unavailable. Retry
  // failed reads, not writes; never build an editable form from default values.
  useEffect(() => {
    if (!statusError && !configError) return;
    const timer = window.setInterval(() => {
      if (statusError) void refetchInfraStatus();
      if (configError) void refetchInfraConfig();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [statusError, configError, refetchInfraStatus, refetchInfraConfig]);

  if (loading) {
    return (
      <div className="infrastructure-page infra-loading" role="status" aria-busy="true" aria-label={t('infrastructure.title')}>
        <Loader2 className="animate-spin" size={32} />
      </div>
    );
  }

  // If the live infrastructure status can't be loaded, do NOT render the editable form: it would seed
  // from component defaults (sqlite/local/built-in:false) and a Save could flip a running backend to
  // external+empty. Show an error + retry instead. (#488 review)
  if (statusError || configError || !infraStatus) {
    return (
      <div className="infrastructure-page">
        <PageHeader title={t('infrastructure.title')} subtitle={t('infrastructure.subtitle')} />
        <div className="infra-card status-error-card">
          <AlertTriangle size={32} className="status-error-icon" />
          <p className="status-error-text" role="alert">{t('infrastructure.statusLoadError')}</p>
          <button className="btn-secondary status-error-retry" onClick={() => window.location.reload()}>
            {t('common.retry')}
          </button>
        </div>
      </div>
    );
  }

  // A control here can be ineffective for two different reasons, and they need OPPOSITE advice:
  //   - an environment variable (or a project .env) supplies the value, so it outranks anything saved
  //     here until the deployment changes — the gateway reports this in `envPinned`;
  //   - the value WAS saved and the server has not been restarted yet — a restart applies it.
  // Both look identical as "running differs from saved", which is why drift alone used to be reported
  // as an environment pin even on a stock stack with no variable set anywhere (#1082).
  const settingNote = (envKey: string, running: unknown, saved: unknown) => {
    if (infraStatus?.envPinned?.includes(envKey)) {
      return (
        <p className="env-pin-note">
          <AlertTriangle size={14} /> {t('infrastructure.envPinNote', { name: envKey })}
        </p>
      );
    }
    // Suppressed only while the request is actually in flight. `saving` is that flag; `savePending` is
    // a latch set once a save SUCCEEDS and cleared only by a restart's page reload, so gating on it
    // hid this note for the whole life of the page from the first successful save — which is exactly
    // the state it exists to report, and exactly what the operator who chose "Restart Later" is in.
    const pendingRestart = !configSave.saving && !!infraStatus && !!savedConfig && running !== saved;
    return pendingRestart ? (
      <p className="env-pin-note">
        <AlertTriangle size={14} /> {t('infrastructure.pendingRestartNote')}
      </p>
    ) : null;
  };

  return (
    <div className="infrastructure-page">
      <PageHeader title={t('infrastructure.title')} subtitle={t('infrastructure.subtitle')} />

      <nav className="infra-links" aria-label={t('infrastructure.title')}>
        <a href="#infra-database"><span aria-hidden="true">01</span>{t('infrastructure.database.title')}</a>
        <a href="#infra-storage"><span aria-hidden="true">02</span>{t('infrastructure.storage.title')}</a>
        <a href="#infra-redis"><span aria-hidden="true">03</span>{t('infrastructure.redis.title')}</a>
        <a href="#infra-engine"><span aria-hidden="true">04</span>{t('infrastructure.engine.title')}</a>
        {isAdmin && <>
          <a href="#browser-plugins"><span aria-hidden="true">05</span>{t('infrastructure.browserPlugins.selection.compactTitle')}</a>
          <a href="#infra-logs"><span aria-hidden="true">06</span>{t('operationalLogs.title')}</a>
          {savedConfig?.media && <a href="#infra-media"><span aria-hidden="true">07</span>{t('infrastructure.media.title')}</a>}
        </>}
      </nav>

      <div className="infra-sections">
        <DatabaseSection configForm={configForm} infraStatus={infraStatus} dataBackup={dataBackup}
          note={settingNote('DATABASE_TYPE', infraStatus.database.type, savedConfig?.database.type)} />
        <div className="infra-services">
          <StorageSection configForm={configForm} infraStatus={infraStatus}
            note={settingNote('STORAGE_TYPE', infraStatus.storage.type, savedConfig?.storage.type)} />
          <RedisSection configForm={configForm} infraStatus={infraStatus}
            note={settingNote('REDIS_ENABLED', infraStatus.redis.enabled, savedConfig?.redis.enabled)} />
        </div>
        <EngineSection configForm={configForm} infraStatus={infraStatus} engines={engines} currentEngine={currentEngine}
          note={settingNote('ENGINE_TYPE', infraStatus.engine.type, savedConfig?.engine.type)}
          browserRuntime={(
            <details className="browser-host-settings"><summary>{t('infrastructure.browserPlugins.selection.advancedHost')}</summary><BrowserRuntimeSection
              engine={configForm.engineConfig}
              updateEngine={configForm.updateEngineConfig}
              dirty={browserDraftUnsaved}
              inventory={savedConfig ? browserQuery.data : undefined}
              loading={browserQuery.isLoading || !savedConfig}
              error={browserQuery.isError}
              refresh={() => { void browserQuery.refetch(); }}
              checking={browserPreflight.checking}
              lastCheck={browserPreflight.lastCheck}
              validate={browserPreflight.validate}
              isAdmin={isAdmin}
              configurationEditable={isAdmin && !browserSwitch.busy && !configSave.saving && browserSwitch.status.isSuccess && browserSwitch.status.data.strategy === null && !browserSwitch.status.data.managed.activeReference}
              managedSelected={!!browserSwitch.status.data?.managed.activeReference || !!browserSwitch.status.data?.managed.currentRuntime.reference}
            /></details>
          )}
        />
        {/* Browser management and logs operate independently of Save. */}
        {isAdmin && <BrowserPluginManagerSection isAdmin={isAdmin} switching={browserSwitch} configurationBusy={configSave.saving || browserDraftUnsaved} inventory={browserQuery.isSuccess ? browserQuery.data : undefined} />}
      </div>
      {isAdmin && <div id="infra-logs"><OperationalLogsSection /></div>}
      {isAdmin && savedConfig?.media && <MediaSection settings={media} saved={savedConfig.media} formRef={mediaForm} />}
      <footer className="page-footer" id="infra-save">
        <button className="btn-primary large" onClick={configSave.saveConfig} disabled={configSave.saving || browserSwitch.busy || !savedConfig}>
          {configSave.saving ? <Loader2 className="animate-spin" size={20} /> : <Save size={20} />}
          {configSave.saving ? t('infrastructure.saving') : t('infrastructure.saveConfig')}
        </button>
      </footer>

      <InfrastructureRestartDialog restartFlow={restartFlow} dataBackup={dataBackup} browserRestartUnsafe={browserRestartUnsafe} />
    </div>
  );
}
