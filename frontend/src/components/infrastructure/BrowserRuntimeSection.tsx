import { AlertTriangle, CheckCircle, HardDrive, Loader2, RefreshCcw, ShieldAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { type BrowserInventory, type BrowserValidationRequest, type BrowserProbeResult } from '../../services/api';
import type { BrowserConfigField, EngineConfig } from '../../hooks/useInfraConfigForm';
import { browserDraft, browserValidationKey, type BrowserPreflightView } from '../../hooks/useBrowserPreflight';

export interface BrowserRuntimeSectionProps {
  engine: EngineConfig;
  updateEngine: (key: keyof EngineConfig, value: string | boolean) => void;
  dirty: boolean;
  inventory?: BrowserInventory;
  loading: boolean;
  error: boolean;
  refresh: () => void;
  checking: boolean;
  lastCheck: BrowserPreflightView | null;
  validate: (config: BrowserValidationRequest) => Promise<BrowserProbeResult>;
  isAdmin: boolean;
  configurationEditable: boolean;
  managedSelected: boolean;
}

/** Built-in and previously installed host browser choices are discovered, never hardcoded. */
export function BrowserRuntimeSection({
  engine, updateEngine, dirty, inventory, loading, error, refresh, checking, lastCheck, validate,
  isAdmin, configurationEditable, managedSelected,
}: BrowserRuntimeSectionProps) {
  const { t } = useTranslation();
  const selection = inventory?.selection;
  const drivers = (inventory?.drivers ?? []).filter(driver => driver.source === 'built-in');
  const pins = selection?.envPinned ?? [];
  const blocked = selection?.blockedByPluginOverride ?? false;
  const canEdit = isAdmin && configurationEditable && !!inventory && !error && !blocked;
  const currentDraft = browserDraft(engine);
  const checked = lastCheck?.key === browserValidationKey(currentDraft) ? lastCheck.result : undefined;
  const selectedDriver = drivers.find(driver => driver.type === engine.browserType);
  const editable = (key: BrowserConfigField) =>
    canEdit && !pins.includes({
      browserType: 'BROWSER_TYPE',
      browserExecutablePath: 'BROWSER_EXECUTABLE_PATH',
      browserProfileBasePath: 'BROWSER_PROFILE_BASE_PATH',
    }[key]);

  return (
    <div className="browser-runtime" data-testid="browser-runtime">
      <div className="browser-runtime-header">
        <div>
          <h3><HardDrive size={17} aria-hidden="true" /> {t('infrastructure.browser.title')}</h3>
          <p className="muted-hint">{t('infrastructure.browser.subtitle')}</p>
        </div>
        <button className="btn-secondary btn-sm" type="button" onClick={refresh} disabled={loading}>
          <RefreshCcw size={14} aria-hidden="true" /> {t('infrastructure.browser.refresh')}
        </button>
      </div>

      {loading && !inventory && <p role="status"><Loader2 size={14} className="animate-spin" /> {t('infrastructure.browser.loading')}</p>}
      {(error || (!loading && !inventory)) && (
        <p role="alert" className="browser-runtime-alert browser-runtime-error">
          <AlertTriangle size={17} aria-hidden="true" /> {t('infrastructure.browser.unavailableApi')}
        </p>
      )}

      {inventory && <>
        {managedSelected && <p className="muted-hint">{t('infrastructure.browserPlugins.phase10.hostConfiguration')}</p>}
        <dl className="browser-runtime-summary">
          <div><dt>{t(managedSelected ? 'infrastructure.browserPlugins.phase10.hostRunning' : 'infrastructure.browser.running')}</dt><dd>{selection?.running.type || '—'}</dd></div>
          <div><dt>{t('infrastructure.browser.configured')}</dt><dd>{selection?.configured.type || '—'}</dd></div>
          <div><dt>{t('infrastructure.browser.activation')}</dt><dd>{t('infrastructure.browser.restartRequired')}</dd></div>
        </dl>
        {selection?.pendingRestart && <p className="browser-runtime-alert" role="status">
          <AlertTriangle size={16} aria-hidden="true" /> {t('infrastructure.browser.pendingRestart')}
        </p>}
        {dirty && <p className="browser-runtime-alert" role="status">
          <AlertTriangle size={16} aria-hidden="true" /> {t('infrastructure.browser.unsavedChanges')}
        </p>}
        {blocked && <p className="browser-runtime-alert browser-runtime-error" role="alert">
          <ShieldAlert size={17} aria-hidden="true" /> {t('infrastructure.browser.pluginOverride')}
        </p>}
        {pins.length > 0 && <p className="browser-runtime-alert" role="status">
          <AlertTriangle size={16} aria-hidden="true" /> {t('infrastructure.browser.pinned', { keys: pins.join(', ') })}
        </p>}
        <div className="form-group">
          <label htmlFor="infra-browser-type">{t('infrastructure.browser.driver')}</label>
          <select
            id="infra-browser-type"
            value={engine.browserType}
            disabled={!editable('browserType')}
            onChange={event => { updateEngine('browserType', event.target.value); }}
          >
            {!selectedDriver && <option value={engine.browserType} disabled>{engine.browserType} ({t('infrastructure.browser.notRegistered')})</option>}
            {drivers.map(driver => (
              <option key={driver.type} value={driver.type}>
                {driver.displayName} ({driver.available ? t('infrastructure.browser.discovered') : t('infrastructure.browser.notDiscovered')})
              </option>
            ))}
          </select>
          {selectedDriver && <small className="browser-runtime-detail">
            {selectedDriver.available
              ? t('infrastructure.browser.foundAt', { path: selectedDriver.executablePath || '' })
              : selectedDriver.reason || t('infrastructure.browser.notDiscoveredHint')}
          </small>}
        </div>
        <div className="form-group">
          <label htmlFor="infra-browser-executable">{t('infrastructure.browser.executable')}</label>
          <input
            id="infra-browser-executable"
            type="text"
            value={engine.browserExecutablePath}
            disabled={!editable('browserExecutablePath')}
            placeholder={t('infrastructure.browser.executableHint')}
            onChange={event => updateEngine('browserExecutablePath', event.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
        </div>
        <div className="form-group">
          <label htmlFor="infra-browser-profile">{t('infrastructure.browser.profilePath')}</label>
          <input
            id="infra-browser-profile"
            type="text"
            value={engine.browserProfileBasePath}
            disabled={!editable('browserProfileBasePath')}
            placeholder={t('infrastructure.browser.profileHint')}
            onChange={event => updateEngine('browserProfileBasePath', event.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
        </div>
        {selection?.running.type !== engine.browserType &&
          <p className="browser-runtime-alert" role="status"><AlertTriangle size={16} aria-hidden="true" /> {t('infrastructure.browser.profileWarning')}</p>}
        <div className="browser-runtime-actions">
          <button className="btn-secondary btn-sm" type="button" disabled={!canEdit || checking || !selectedDriver}
            onClick={() => { void validate(currentDraft).catch(() => { /* Error is shown in lastCheck. */ }); }}>
            {checking ? <Loader2 size={15} className="animate-spin" aria-hidden="true" /> : <CheckCircle size={15} aria-hidden="true" />}
            {checking ? t('infrastructure.browser.checking') : t('infrastructure.browser.validate')}
          </button>
          {checked && <span role="status" className={checked.available ? 'browser-runtime-valid' : 'browser-runtime-invalid'}>
            {checked.available
              ? t('infrastructure.browser.validated', { path: checked.executablePath || '' })
              : t('infrastructure.browser.validationFailed', { reason: checked.reason || '' })}
          </span>}
        </div>
        <small className="browser-runtime-footnote">{t('infrastructure.browser.filesystemOnly')}</small>
        {isAdmin && selection?.pendingRestart && <div className="browser-runtime-switch" data-testid="browser-switch-panel">
          <h4>{t('infrastructure.browser.switchTitle')}</h4>
          <p className="muted-hint">{t('infrastructure.browser.switchDescription')}</p>
          <p className="muted-hint">{t('infrastructure.browserPlugins.selection.stagedHelp')}</p>
        </div>}
      </>}
    </div>
  );
}
