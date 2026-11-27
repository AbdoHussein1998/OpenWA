import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Activity, Archive, ChevronDown, FileSearch, LayoutDashboard, Radio, RefreshCw, ShieldAlert, SlidersHorizontal } from 'lucide-react';
import { OverviewView, ExplorerView, LiveView, IncidentsView, DiagnosticsView, ArchivesView, type Investigation } from './logging/LogViews';
import './OperationalLogsSection.css';

const VIEWS = [
  { id: 'overview', icon: LayoutDashboard, key: 'overview', label: 'Overview' },
  { id: 'explorer', icon: FileSearch, key: 'explorer', label: 'Explorer' },
  { id: 'live', icon: Radio, key: 'live', label: 'Live' },
  { id: 'incidents', icon: ShieldAlert, key: 'incidents', label: 'Incidents' },
  { id: 'diagnostics', icon: SlidersHorizontal, key: 'diagnostics', label: 'Diagnostics' },
  { id: 'archives', icon: Archive, key: 'archives', label: 'Archives' },
] as const;
type View = typeof VIEWS[number]['id'];

function LoggingPanel() {
  const { t } = useTranslation();
  const [view, setView] = useState<View>('overview');
  const [revision, setRevision] = useState(0);
  const [seed, setSeed] = useState<Investigation>();
  const [explorerKey, setExplorerKey] = useState(0);
  function investigate(next: Investigation) {
    setSeed(next); setExplorerKey(key => key + 1); setView('explorer');
  }
  return <div className="oplog-panel">
    <div className="oplog-toolbar">
      <nav className="oplog-nav" aria-label={t('operationalLogs.views', 'Operational log views')}>
        {VIEWS.map(({ id, icon: Icon, key, label }) => <button key={id} type="button" aria-pressed={view === id} onClick={() => setView(id)}>
          <Icon size={16} aria-hidden={true} />{t(`operationalLogs.${key}`, label)}
        </button>)}
      </nav>
      {view !== 'live' && <button type="button" className="oplog-button" onClick={() => setRevision(n => n + 1)}><RefreshCw size={15} />{t('common.refresh', 'Refresh')}</button>}
    </div>
    {view === 'overview' && <OverviewView revision={revision} />}
    {view === 'explorer' && <ExplorerView key={explorerKey} revision={revision} seed={seed} investigate={investigate} />}
    {view === 'live' && <LiveView investigate={investigate} />}
    {view === 'incidents' && <IncidentsView revision={revision} investigate={investigate} />}
    {view === 'diagnostics' && <DiagnosticsView revision={revision} />}
    {view === 'archives' && <ArchivesView revision={revision} />}
  </div>;
}

/** Mounted only by the admin-only Infrastructure page branch. Collapsing destroys all views and streams. */
export function OperationalLogsSection() {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  return <section className="infra-card infra-operational-logs" aria-labelledby={`${id}-title`}>
    <div className="oplog-section-header">
      <div className="oplog-heading">
        <span className="infra-header-icon"><Activity size={17} aria-hidden={true} /></span>
        <div><h2 id={`${id}-title`}>{t('operationalLogs.title', 'Operational logging')}</h2>
          <p>{t('operationalLogs.subtitle', 'Searchable runtime history, incidents, live events and diagnostic controls.')}</p></div>
      </div>
      <button type="button" className="oplog-button" aria-expanded={expanded} aria-controls={`${id}-content`} onClick={() => setExpanded(v => !v)}>
        {expanded ? t('operationalLogs.collapse', 'Collapse') : t('operationalLogs.open', 'Open logging console')}
        <ChevronDown size={16} className={expanded ? 'oplog-chevron-open' : ''} aria-hidden={true} />
      </button>
    </div>
    <div id={`${id}-content`} hidden={!expanded}>{expanded && <LoggingPanel />}</div>
  </section>;
}
