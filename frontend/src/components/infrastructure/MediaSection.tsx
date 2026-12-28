import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Images } from 'lucide-react';
import type { SavedConfig } from '../../services/api';
import { limits, MiB, type Numeric, type Toggle, type useMediaSettings } from '../../hooks/useMediaSettings';

export function MediaSection({ settings, saved, formRef }: {
  settings: ReturnType<typeof useMediaSettings>;
  saved: NonNullable<SavedConfig['media']>;
  formRef: RefObject<HTMLFormElement | null>;
}) {
  const { t } = useTranslation();
  const { draft, update } = settings;
  const label = (key: string) => t('infrastructure.media.' + key);
  const toggle = (key: Toggle, disabled = false) => {
    const pinned = saved.pinned.includes(key);
    return (
      <div className="toggle-row">
        <div className="toggle-info">
          <label htmlFor={'media-' + key}>{label(key)}</label>
          <small>{label(key + 'Hint')}</small>
          {pinned && <small>{label('pinned')}</small>}
        </div>
        <label className="toggle-switch">
          <input type="checkbox" id={'media-' + key} checked={draft[key] ?? saved[key]}
            disabled={pinned || disabled} onChange={e => update({ [key]: e.target.checked })} />
          <span className="toggle-slider" />
        </label>
      </div>
    );
  };
  const field = (key: Numeric) => {
    const pinned = saved.pinned.includes(key);
    const { scale, max } = limits[key];
    return (
      <div className="form-group">
        <label htmlFor={'media-' + key}>{label(key)}</label>
        <input id={'media-' + key} type="number" min={key === 'retentionDays' ? 0 : 1 / scale}
          step={scale === MiB ? 'any' : 1 / scale} max={draft[key] === undefined ? Math.max(max, saved[key] / scale) : max}
          required disabled={pinned} value={draft[key] ?? saved[key] / scale}
          onChange={e => update({ [key]: e.target.value })} />
        {pinned && <small>{label('pinned')}</small>}
      </div>
    );
  };
  return (
    <section className="infra-card" id="infra-media" aria-labelledby="infra-media-title">
      <div className="card-header">
        <div className="header-left">
          <span className="infra-header-icon"><Images size={18} aria-hidden="true" /></span>
          <h2 id="infra-media-title">{label('title')}</h2>
        </div>
      </div>
      <p className="media-hint">{label('hint')}</p>
      {saved.pendingRestart && <p className="env-pin-note">{t('infrastructure.pendingRestartNote')}</p>}
      <form className="media-settings" ref={formRef} onSubmit={e => e.preventDefault()}>
        <div className="config-form">
          {toggle('downloadEnabled')}
          {toggle('onDemand', !(draft.downloadEnabled ?? saved.downloadEnabled))}
          <div className="form-row">{field('timeoutMs')}{field('concurrency')}</div>
          {field('maxBytes')}
        </div>
        <div className="config-form">
          {toggle('archiveEnabled')}
          {toggle('archiveOutbound', !(draft.archiveEnabled ?? saved.archiveEnabled))}
          <div className="form-row">{field('archiveMaxBytes')}{field('retentionDays')}</div>
          <p className="media-hint">{label('retentionHint')}</p>
          {settings.reducing && <label className="media-confirm">
            <input type="checkbox" required checked={settings.confirmed} onChange={e => settings.confirm(e.target.checked)} />
            {label('confirm')}
          </label>}
        </div>
      </form>
    </section>
  );
}
