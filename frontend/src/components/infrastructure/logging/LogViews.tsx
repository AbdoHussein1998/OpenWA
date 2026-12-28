import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, Loader2, Download, Search, Radio, Square, ChevronRight } from 'lucide-react';
import {
  LOGS, LOG_LEVELS, FILTER_FIELDS, DIAGNOSTIC_SCOPES, EXPORT_SCOPES, MAX_ARCHIVE_DOWNLOAD_BYTES,
  queryPath, explorerQuery, readLive, appendLiveEvent, changeDiagnostic, downloadLogFile,
  type Coverage, type LogEvent, type LogPage, type IncidentPage, type IncidentDetail, type Archive,
  type Diagnostics, type Stats, type LogStatus, type FilterField, type DiagnosticScope, type ExportScope,
} from '../../../services/operationalLogs';
import { useLogRead, useLogAction } from './useLogRequest';

export type Investigation = { field: FilterField; value: string };
export type Investigate = (investigation: Investigation) => void;
const fmt = (value?: number | null) => typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString() : '—';
function bytes(value?: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (value < 1024) return `${value} B`;
  return value < 1048576 ? `${(value / 1024).toFixed(1)} KiB` : `${(value / 1048576).toFixed(1)} MiB`;
}
function Json({ value }: { value: unknown }) {
  return <pre className="oplog-json" dir="ltr">{JSON.stringify(value, null, 2)}</pre>;
}
function ReadNotice({ loading, error }: { loading?: boolean; error?: string }) {
  const { t } = useTranslation();
  return <>{loading && <p className="oplog-notice" role="status"><Loader2 size={15} className="animate-spin" />{t('operationalLogs.loading', 'Loading…')}</p>}
    {error && <p className="oplog-error" role="alert"><AlertCircle size={16} />{error}</p>}</>;
}
function CoverageNotice({ coverage }: { coverage?: Coverage }) {
  const { t } = useTranslation();
  if (!coverage) return null;
  return <div className={`oplog-notice ${coverage.completeness === 'partial' ? 'oplog-warning' : ''}`}>
    <AlertCircle size={15} /> <div>{coverage.completeness === 'partial'
      ? t('operationalLogs.partial', 'Partial evidence — some records may be missing or delayed.')
      : t('operationalLogs.bestEffort', 'Best-effort coverage — not proof of complete capture.')}
      {!!coverage.issues?.length && <small dir="ltr">{coverage.issues.join(' · ')}</small>}
    </div>
  </div>;
}
function Metric({ label, children }: { label: string; children: ReactNode }) {
  return <div className="oplog-metric"><small>{label}</small><strong>{children}</strong></div>;
}
function Empty({ children }: { children?: ReactNode }) {
  const { t } = useTranslation();
  return <p className="oplog-empty">{children ?? t('operationalLogs.noResults', 'No records in this result.')}</p>;
}
function Severity({ level }: { level: string }) {
  return <span className={`oplog-level ${level === 'fatal' || level === 'error' ? 'oplog-level-error' : level === 'warn' ? 'oplog-level-warn' : ''}`}>{level.toUpperCase()}</span>;
}
function EventTable({ events, investigate, inspect }: { events: LogEvent[]; investigate: Investigate; inspect: (event: LogEvent) => void }) {
  const { t } = useTranslation();
  if (!events.length) return <Empty />;
  return <div className="oplog-table-scroll" role="region" aria-label={t('operationalLogs.eventTable', 'Operational event table')} tabIndex={0}>
    <table className="oplog-table"><thead><tr>
      <th scope="col">{t('operationalLogs.utcTime', 'UTC time')}</th><th scope="col">{t('operationalLogs.severity', 'Severity')}</th>
      <th scope="col">{t('operationalLogs.event', 'Event / component')}</th><th scope="col">{t('operationalLogs.session', 'Session')}</th>
      <th scope="col">{t('operationalLogs.details', 'Details')}</th>
    </tr></thead><tbody>{events.map(event => <tr key={event.eventId}>
      <td dir="ltr" className="oplog-time">{event.timestamp.replace('T', ' ').replace('Z', '')}</td>
      <td><Severity level={event.level} /></td>
      <td><strong dir="ltr">{event.eventType || event.context || '—'}</strong><small dir="ltr">{event.component || event.context}</small>
        {event.message && <small className="oplog-preview" dir="auto">{event.message.slice(0, 160)}{event.message.length > 160 ? '…' : ''}</small>}</td>
      <td>{event.sessionId ? <button type="button" className="oplog-link" dir="ltr" onClick={() => investigate({ field: 'sessionId', value: event.sessionId! })}>{event.sessionId}</button> : '—'}</td>
      <td><button type="button" className="oplog-button" onClick={() => inspect(event)}>{t('operationalLogs.inspect', 'Inspect')}</button></td>
    </tr>)}</tbody></table>
  </div>;
}
function EventDetail({ event, close, investigate }: { event: LogEvent; close: () => void; investigate: Investigate }) {
  const { t } = useTranslation();
  const filters = FILTER_FIELDS.filter(field => typeof event[field] === 'string');
  return <section className="oplog-detail" aria-label={t('operationalLogs.details', 'Details')}>
    <div className="oplog-row"><h3>{t('operationalLogs.details', 'Details')}</h3><button type="button" className="oplog-button" onClick={close}>{t('common.close', 'Close')}</button></div>
    <div className="oplog-actions">{filters.map(field => <button type="button" className="oplog-button" key={field} onClick={() => investigate({ field, value: String(event[field]) })}>{t('operationalLogs.filterBy', 'Filter by')} {field}</button>)}</div>
    <Json value={event} />
  </section>;
}
function Pagination({ cursor, next, reset, busy, atFirst }: { cursor?: string | null; next: (cursor: string) => void; reset: () => void; busy: boolean; atFirst: boolean }) {
  const { t } = useTranslation();
  return <div className="oplog-actions oplog-pagination">
    <button type="button" className="oplog-button" onClick={reset} disabled={busy || atFirst}>{t('operationalLogs.newest', 'Newest results')}</button>
    <button type="button" className="oplog-button" onClick={() => { if (cursor) next(cursor); }} disabled={!cursor || busy}>{t('common.next', 'Next')} <ChevronRight size={14} /></button>
  </div>;
}

export function OverviewView({ revision }: { revision: number }) {
  const { t } = useTranslation();
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => { if (!document.hidden) setRefresh(n => n + 1); }, 10000);
    return () => window.clearInterval(timer);
  }, []);
  const status = useLogRead<LogStatus>(`${LOGS}/status`, revision + refresh);
  const stream = status.data?.hotStorage?.stream;
  // The old archive status remains usable when the hot index is disabled/unavailable.
  const statistics = useLogRead<Stats>(status.data?.hotStorage?.available ? queryPath(`${LOGS}/statistics`, { range: '24h' }) : null, revision);
  const s = status.data, stats = statistics.data;
  const writer = s?.writer;
  const queuePct = writer && writer.queueCapacityBytes > 0 ? Math.min(100, 100 * writer.queueBytes / writer.queueCapacityBytes) : undefined;
  return <div className="oplog-view">
    <ReadNotice {...status} />
    {s && <>
      <div className="oplog-metrics">
        <Metric label={t('operationalLogs.hotIndex', 'Hot index')}>{s.hotStorage?.available ? t('operationalLogs.available', 'Available') : t('operationalLogs.unavailable', 'Unavailable')}</Metric>
        <Metric label={t('operationalLogs.retention', 'Search retention')}>{s.hotStorage ? `${s.hotStorage.retentionHours} h` : '—'}</Metric>
        <Metric label={t('operationalLogs.dropped', 'Dropped events')}>{fmt(s.droppedEvents)}</Metric>
        <Metric label={t('operationalLogs.archiveBacklog', 'Archive backlog')}>{bytes(s.backlogBytes)}</Metric>
      </div>
      {stream && stream.mode !== 'disabled' && <div className="oplog-metrics">
        <Metric label="WebSocket">{stream.mode === 'polling' ? t('operationalLogs.polling') : stream.connected ? t('operationalLogs.connected') : t('operationalLogs.reconnecting')}</Metric>
        <Metric label={t('operationalLogs.pendingStream')}>{fmt(stream.pendingRecords)} · {bytes(stream.pendingBytes)}</Metric>
        <Metric label={t('operationalLogs.ackDelay')}>{stream.latencyMs == null ? '—' : stream.latencyMs + ' ms'}</Metric>
        <Metric label={t('operationalLogs.lastAck')}>{stream.lastAckAt ? new Date(stream.lastAckAt).toLocaleString() : '—'}</Metric>
        <Metric label={t('operationalLogs.retries')}>{fmt(stream.reconnects)}</Metric>
        <Metric label={t('operationalLogs.lastSweep')}>{s.lastCleanupAt ? new Date(s.lastCleanupAt).toLocaleString() : '—'}</Metric>
      </div>}
      <CoverageNotice coverage={s.hotStorage} />
      {!s.hotStorage && <p className="oplog-notice">{t('operationalLogs.olderBackend', 'Hot storage is not reported by this backend. Install the logging backend patches to use the new views.')}</p>}
      <div className="oplog-metrics">
        <Metric label={t('operationalLogs.writerQueue', 'Writer queue')}>{bytes(writer?.queueBytes)}{queuePct !== undefined && <small>{queuePct.toFixed(1)}%</small>}</Metric>
        <Metric label={t('operationalLogs.archiveCatalog', 'Archive catalog')}>{s.archiveCatalogAvailable ? t('operationalLogs.available', 'Available') : t('operationalLogs.unavailable', 'Unavailable')}</Metric>
        <Metric label={t('operationalLogs.storageLevel', 'Storage level')}>{s.archiveLevel?.toUpperCase() || '—'}</Metric>
        <Metric label={t('operationalLogs.consoleLevel', 'Console level')}>{s.consoleLevel?.toUpperCase() || '—'}</Metric>
      </div>
      {s.writerFailed && <p className="oplog-error" role="alert">{t('operationalLogs.writerFailed', 'Writer failure reported. Check storage health.')}</p>}
      <details className="oplog-fold"><summary>{t('operationalLogs.healthDetails', 'Storage, writer and indexing details')}</summary><Json value={s} /></details>
    </>}
    <h3>{t('operationalLogs.statistics', 'Indexed event statistics')}</h3><ReadNotice {...statistics} />
    {stats && <>
      <CoverageNotice coverage={stats.coverage} />
      <p className="oplog-muted">{fmt(stats.countedEvents)} · {stats.truncated ? t('operationalLogs.sampled', 'Newest matching sample (capped at 10,000), not a total.') : t('operationalLogs.indexedCount', 'Indexed events in the last 24 hours.')}</p>
      <div className="oplog-metrics">{LOG_LEVELS.map(level => <Metric key={level} label={level.toUpperCase()}>{fmt(stats.byLevel[level] ?? 0)}</Metric>)}</div>
      <details className="oplog-fold"><summary>{t('operationalLogs.hourly', 'Hourly counts (UTC)')}</summary>
        <div className="oplog-hourly">{stats.hourly.map(row => <div key={row.hour}><time dir="ltr">{row.hour}</time><div className="oplog-bar"><span style={{ width: `${100 * row.count / Math.max(1, ...stats.hourly.map(h => h.count))}%` }} /></div><span>{fmt(row.count)}</span></div>)}</div>
      </details>
    </>}
    <p className="oplog-muted">{t('operationalLogs.settingsReadOnly', 'Logging settings shown here are read-only. Change deployment environment settings separately.')}</p>
  </div>;
}

export function ExplorerView({ revision, seed, investigate }: { revision: number; seed?: Investigation; investigate: Investigate }) {
  const { t } = useTranslation();
  const [level, setLevel] = useState('');
  const [field, setField] = useState<FilterField>(seed?.field ?? 'sessionId');
  const [value, setValue] = useState(seed?.value ?? '');
  const [applied, setApplied] = useState(() => explorerQuery('', seed?.field ?? 'sessionId', seed?.value ?? ''));
  const [cursor, setCursor] = useState<string>();
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState<string>();
  const result = useLogRead<LogPage>(queryPath(LOGS, { ...applied, cursor }), revision + refresh);
  const detail = useLogRead<LogEvent>(selected ? `${LOGS}/events/${encodeURIComponent(selected)}` : null, revision + refresh);
  function move(next?: string) { setSelected(undefined); setCursor(next); setRefresh(v => v + 1); }
  return <div className="oplog-view">
    <form className="oplog-form" onSubmit={event => { event.preventDefault(); setApplied(explorerQuery(level, field, value)); move(); }}>
      <label>{t('operationalLogs.severity', 'Severity')}<select value={level} onChange={event => setLevel(event.target.value)}><option value="">{t('operationalLogs.all', 'All')}</option>{LOG_LEVELS.map(l => <option key={l} value={l}>{l.toUpperCase()}</option>)}</select></label>
      <label>{t('operationalLogs.filter', 'Filter field')}<select value={field} onChange={event => setField(event.target.value as FilterField)}>{FILTER_FIELDS.map(f => <option key={f}>{f}</option>)}</select></label>
      <label className="oplog-grow">{t('operationalLogs.exactValue', 'Exact value')}<input value={value} dir="ltr" maxLength={160} onChange={event => setValue(event.target.value)} /></label>
      <button className="btn-primary oplog-primary" type="submit"><Search size={16} />{t('operationalLogs.search', 'Search')}</button>
    </form>
    <p className="oplog-muted">{t('operationalLogs.searchHint', 'Last 24 hours · exact server-side filters · newest first. Refresh from the newest results if a cursor expires.')}</p>
    <ReadNotice {...result} />
    {result.data && <><CoverageNotice coverage={result.data.coverage} /><small className="oplog-muted" dir="ltr">{result.data.from} — {result.data.to}</small>
      <EventTable events={result.data.events} investigate={investigate} inspect={event => setSelected(event.eventId)} />
      <Pagination cursor={result.data.nextCursor} next={move} reset={() => move()} busy={result.loading} atFirst={!cursor} /></>}
    {result.error && cursor && <button type="button" className="oplog-button" onClick={() => move()}>{t('operationalLogs.newest', 'Newest results')}</button>}
    {selected && <><ReadNotice {...detail} />{detail.data && <EventDetail event={detail.data} close={() => setSelected(undefined)} investigate={investigate} />}</>}
  </div>;
}

export function LiveView({ investigate }: { investigate: Investigate }) {
  const { t } = useTranslation();
  const [events, setEvents] = useState<LogEvent[]>([]);
  const [selected, setSelected] = useState<LogEvent>();
  const [state, setState] = useState<'stopped' | 'connecting' | 'connected' | 'gap' | 'ended' | 'failed'>('stopped');
  const [error, setError] = useState<string>();
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => { active.current?.abort(); active.current = null; }, []);
  function stop() { active.current?.abort(); active.current = null; setState('stopped'); }
  function start() {
    if (active.current) return;
    const controller = new AbortController(); active.current = controller;
    setEvents([]); setSelected(undefined); setError(undefined); setState('connecting');
    void readLive(controller.signal, frame => {
      if (active.current !== controller || controller.signal.aborted) return;
      if (frame.kind === 'log') setEvents(old => appendLiveEvent(old, frame.data));
      if (frame.kind === 'ready') setState('connected');
      if (frame.kind === 'gap') setState('gap');
      if (frame.kind === 'end') setState('ended');
    }).catch(error => {
      if (!controller.signal.aborted) { setState('failed'); setError(error instanceof Error ? error.message : 'Stream failed'); }
    }).finally(() => { if (active.current === controller) active.current = null; });
  }
  const connected = state === 'connecting' || state === 'connected';
  const stateText = {
    stopped: t('operationalLogs.stopped', 'Stopped'), connecting: t('operationalLogs.connecting', 'Connecting…'),
    connected: t('operationalLogs.connected', 'Connected — indexed best effort'), gap: t('operationalLogs.gap', 'Coverage gap — refresh Explorer'),
    ended: t('operationalLogs.ended', 'Stream ended — refresh Explorer'), failed: t('operationalLogs.streamFailed', 'Stream interrupted — refresh Explorer'),
  }[state];
  return <div className="oplog-view">
    <div className="oplog-row"><p role="status" className="oplog-notice"><Radio size={16} />{stateText}</p><div className="oplog-actions">
      <button type="button" className="btn-primary oplog-primary" onClick={start} disabled={connected}><Radio size={15} />{t('operationalLogs.startLive', 'Start live feed')}</button>
      <button type="button" className="oplog-button" onClick={stop} disabled={!connected}><Square size={14} />{t('operationalLogs.stop', 'Stop')}</button>
    </div></div>
    <p className="oplog-muted">{t('operationalLogs.liveHint', 'Newest indexed arrivals, up to 200 displayed. The stream is unfiltered, limited to five minutes, and cannot resume missed records.')}</p>
    <ReadNotice error={error} /><EventTable events={events} investigate={investigate} inspect={setSelected} />
    {selected && <EventDetail event={selected} close={() => setSelected(undefined)} investigate={investigate} />}
  </div>;
}

export function IncidentsView({ revision, investigate }: { revision: number; investigate: Investigate }) {
  const { t } = useTranslation();
  const [status, setStatus] = useState(''), [session, setSession] = useState(''), [category, setCategory] = useState('');
  const [applied, setApplied] = useState({ status: '', sessionId: '', category: '' });
  const [cursor, setCursor] = useState<string>(), [refresh, setRefresh] = useState(0), [selected, setSelected] = useState<string>();
  const result = useLogRead<IncidentPage>(queryPath(`${LOGS}/incidents`, { ...applied, cursor, limit: '30' }), revision + refresh);
  const detail = useLogRead<IncidentDetail>(selected ? `${LOGS}/incidents/${encodeURIComponent(selected)}?limit=100` : null, revision + refresh);
  function move(next?: string) { setCursor(next); setSelected(undefined); setRefresh(n => n + 1); }
  const categories = ['BROWSER_RUNTIME_FAILURE', 'BROWSER_LAUNCH_FAILURE', 'PROFILE_LOCK_CONFLICT', 'SESSION_DISCONNECTION', 'ENGINE_INITIALIZATION_FAILURE', 'AUTHENTICATION_FAILURE', 'PROXY_FAILURE', 'RECONNECT_EXHAUSTED', 'PLUGIN_INSTALLATION_FAILURE', 'DATABASE_UNAVAILABLE', 'REDIS_UNAVAILABLE', 'WEBHOOK_DELIVERY_FAILURE', 'LOGGING_DEGRADED', 'RESOURCE_PRESSURE'];
  return <div className="oplog-view">
    <form className="oplog-form" onSubmit={event => { event.preventDefault(); setApplied({ status, sessionId: session.trim(), category }); move(); }}>
      <label>{t('operationalLogs.status', 'Status')}<select value={status} onChange={e => setStatus(e.target.value)}><option value="">{t('operationalLogs.all', 'All')}</option>{['open', 'recovering', 'resolved', 'unresolved'].map(s => <option key={s}>{s}</option>)}</select></label>
      <label>{t('operationalLogs.category', 'Category')}<select value={category} onChange={e => setCategory(e.target.value)}><option value="">{t('operationalLogs.all', 'All')}</option>{categories.map(c => <option key={c}>{c}</option>)}</select></label>
      <label className="oplog-grow">{t('operationalLogs.session', 'Session')}<input value={session} dir="ltr" maxLength={160} onChange={e => setSession(e.target.value)} /></label>
      <button type="submit" className="btn-primary oplog-primary"><Search size={16} />{t('operationalLogs.search', 'Search')}</button>
    </form><ReadNotice {...result} />
    {result.data && <><CoverageNotice coverage={result.data.coverage} />{!result.data.incidents.length && <Empty />}
      <div className="oplog-list">{result.data.incidents.map(incident => <article className="oplog-list-item" key={incident.incidentId}>
        <div className="oplog-grow"><strong dir="ltr">{incident.category}</strong><small dir="ltr">{incident.sessionId || incident.incidentId}</small><small dir="ltr">{incident.openedAt}</small>
          <small>{fmt(incident.recoveryAttempts)} {t('operationalLogs.recoveryAttempts', 'recovery attempts')}{incident.partial ? ` · ${t('operationalLogs.partialLabel', 'Partial')}` : ''}</small></div>
        <span className={`oplog-state ${incident.status === 'resolved' ? 'oplog-good' : 'oplog-warning'}`}>{incident.status}</span>
        <div className="oplog-actions"><button type="button" className="oplog-button" onClick={() => setSelected(incident.incidentId)}>{t('operationalLogs.evidence', 'Evidence')}</button>
          <button type="button" className="oplog-button" onClick={() => investigate({ field: 'incidentId', value: incident.incidentId })}>{t('operationalLogs.hotLogs', 'Hot logs')}</button></div>
      </article>)}</div><Pagination cursor={result.data.nextCursor} next={move} reset={() => move()} atFirst={!cursor} busy={result.loading} /></>}
    {result.error && cursor && <button type="button" className="oplog-button" onClick={() => move()}>{t('operationalLogs.newest', 'Newest results')}</button>}
    {selected && <><ReadNotice {...detail} />{detail.data && <section className="oplog-detail"><div className="oplog-row"><h3>{t('operationalLogs.evidence', 'Evidence')}</h3><button type="button" className="oplog-button" onClick={() => setSelected(undefined)}>{t('common.close', 'Close')}</button></div>
      <CoverageNotice coverage={detail.data.coverage} />{detail.data.evidenceTruncated && <p className="oplog-warning">{t('operationalLogs.evidenceTruncated', 'Evidence capped at 100 records.')}</p>}
      <p className="oplog-muted">{t('operationalLogs.causeHint', 'Observed failures and recovery do not establish the underlying cause.')}</p><Json value={detail.data} /></section>}</>}
  </div>;
}

export function DiagnosticsView({ revision }: { revision: number }) {
  const { t } = useTranslation();
  const [refresh, setRefresh] = useState(0);
  const result = useLogRead<Diagnostics>(`${LOGS}/diagnostics`, revision + refresh);
  const action = useLogAction();
  const [scope, setScope] = useState<DiagnosticScope>('sessionId'), [target, setTarget] = useState(''), [minutes, setMinutes] = useState(15);
  const [exportScope, setExportScope] = useState<ExportScope>('incidentId'), [exportTarget, setExportTarget] = useState('');
  const d = result.data;
  const scopes: DiagnosticScope[] = [...DIAGNOSTIC_SCOPES, ...(d?.allowGlobal ? ['global' as const] : [])];
  const changed = () => setRefresh(n => n + 1);
  return <div className="oplog-view">
    <ReadNotice {...result} /><ReadNotice error={action.error} />{action.notice && <p className="oplog-notice" role="status">{action.notice}</p>}
    <h3>{t('operationalLogs.traceOverride', 'Temporary storage verbosity')}</h3>
    <p className="oplog-muted">{t('operationalLogs.traceHint', 'Overrides are process-local and expire automatically. They do not change console verbosity. The server enforces duration and scope limits.')}</p>
    {d && !d.enabled && <p className="oplog-warning">{t('operationalLogs.diagnosticsDisabled', 'Diagnostics disabled by deployment configuration.')}</p>}
    <form className="oplog-form" onSubmit={e => { e.preventDefault(); void action.run(signal => changeDiagnostic('POST', signal, { scope, ...(scope === 'global' ? {} : { value: target.trim() }), durationMinutes: minutes }), t('operationalLogs.activated', 'Diagnostic activation returned successfully.'), changed); }}>
      <label>{t('operationalLogs.scope', 'Scope')}<select value={scope} onChange={e => { const s = e.target.value as DiagnosticScope; setScope(s); if (s === 'global') setMinutes(5); }}>{scopes.map(s => <option key={s}>{s}</option>)}</select></label>
      {scope !== 'global' && <label className="oplog-grow">{t('operationalLogs.identifier', 'Identifier')}<input required value={target} dir="ltr" maxLength={160} onChange={e => setTarget(e.target.value)} /></label>}
      <label>{t('operationalLogs.minutes', 'Minutes')}<input type="number" required min={1} max={scope === 'global' ? 5 : 60} step={1} value={minutes} onChange={e => setMinutes(Number(e.target.value))} /></label>
      <button type="submit" className="btn-primary oplog-primary" disabled={action.busy || !d?.enabled || !scopes.includes(scope) || (scope !== 'global' && !target.trim())}>{t('operationalLogs.activate', 'Activate TRACE')}</button>
    </form>
    {scope === 'global' && <p className="oplog-warning">{t('operationalLogs.globalWarning', 'Global TRACE may increase log volume for all sessions.')}</p>}
    {d && <><div className="oplog-metrics">
      <Metric label={t('operationalLogs.activeOverrides', 'Reported active overrides')}>{d.active.length} / 16</Metric><Metric label={t('operationalLogs.recorderEvents', 'Buffered events')}>{fmt(d.flightRecorder.bufferedEvents)}</Metric>
      <Metric label={t('operationalLogs.recorderMemory', 'Recorder memory')}>{bytes(d.flightRecorder.bufferedBytes)}</Metric><Metric label={t('operationalLogs.replayAttempts', 'Replay attempts')}>{fmt(d.flightRecorder.replayAttemptedEvents)}</Metric>
    </div>
    <p className="oplog-muted">{t('operationalLogs.expiryHint', 'Refresh to reconcile expired scopes. Replay attempts do not confirm persistence.')} · PID {d.processId}</p>
    {d.active.map(item => <article className="oplog-list-item" key={item.id}><div className="oplog-grow"><strong dir="ltr">{item.scope}: {item.value ?? 'global'}</strong><small dir="ltr">{t('operationalLogs.expires', 'Expires')} {item.expiresAt}</small></div>
      <button type="button" className="oplog-button" disabled={action.busy} onClick={() => void action.run(signal => changeDiagnostic('DELETE', signal, item.id), t('operationalLogs.cancelled', 'Diagnostic override cancelled.'), changed)}>{t('common.cancel', 'Cancel')}</button></article>)}
    <details className="oplog-fold"><summary>{t('operationalLogs.recorderDetails', 'Flight recorder details')}</summary><Json value={d.flightRecorder} /></details></>}
    <h3>{t('operationalLogs.export', 'Support export')}</h3>
    <p className="oplog-muted">{t('operationalLogs.exportHint', 'Sanitized, bounded evidence ZIP; handle it as confidential. Export and TRACE actions are audited by the backend.')}</p>
    <form className="oplog-form" onSubmit={e => { e.preventDefault(); void action.run(signal => downloadLogFile(`${LOGS}/export`, 'al-hakim-log-support.zip', signal, { scope: exportScope, value: exportTarget.trim() }), t('operationalLogs.downloadStarted', 'Download handed to the browser.')); }}>
      <label>{t('operationalLogs.scope', 'Scope')}<select value={exportScope} onChange={e => setExportScope(e.target.value as ExportScope)}>{EXPORT_SCOPES.map(s => <option key={s}>{s}</option>)}</select></label>
      <label className="oplog-grow">{t('operationalLogs.identifier', 'Identifier')}<input required value={exportTarget} dir="ltr" maxLength={160} onChange={e => setExportTarget(e.target.value)} /></label>
      <button type="submit" className="oplog-button" disabled={action.busy || !d?.enabled || !exportTarget.trim()}><Download size={15} />{t('operationalLogs.downloadZip', 'Download support ZIP')}</button>
    </form>
    {action.busy && <ReadNotice loading />}
  </div>;
}

export function ArchivesView({ revision }: { revision: number }) {
  const { t } = useTranslation();
  const [date, setDate] = useState(''), [appliedDate, setAppliedDate] = useState(''), [historyDate, setHistoryDate] = useState(''), [refresh, setRefresh] = useState(0);
  const result = useLogRead<Archive[]>(queryPath(`${LOGS}/archives`, { dateUtc: appliedDate }), revision + refresh);
  const history = useLogRead<unknown>(historyDate ? queryPath(`${LOGS}/history`, { dateUtc: historyDate, limit: '50' }) : null, revision + refresh);
  const action = useLogAction();
  return <div className="oplog-view">
    <form className="oplog-form" onSubmit={e => { e.preventDefault(); setAppliedDate(date); setHistoryDate(''); setRefresh(v => v + 1); }}>
      <label>{t('operationalLogs.utcDate', 'UTC date')}<input type="date" value={date} onChange={e => setDate(e.target.value)} /></label>
      <button type="submit" className="btn-primary oplog-primary"><Search size={16} />{t('operationalLogs.findArchives', 'Find archives')}</button>
      <button type="button" className="oplog-button" disabled={!date} onClick={() => { setHistoryDate(date); setRefresh(n => n + 1); }}>{t('operationalLogs.readHistory', 'Read date history')}</button>
    </form>
    <p className="oplog-muted">{t('operationalLogs.archiveHint', 'Catalog capped at 150 entries. Date history is limited to 50 events. Browser downloads are capped at 128 MiB; use an authenticated API client for larger archives.')}</p>
    <ReadNotice {...result} /><ReadNotice error={action.error} />{action.notice && <p role="status" className="oplog-notice">{action.notice}</p>}
    {result.data && <>{!result.data.length && <Empty />}{result.data.map(archive => <article className="oplog-list-item" key={archive.id}>
      <div className="oplog-grow"><strong dir="ltr">{archive.dateUtc}</strong><small dir="ltr">{archive.instanceId}</small><small>{fmt(archive.entryCount)} · {bytes(archive.compressedBytes)}</small></div>
      <button type="button" className="oplog-button" disabled={action.busy || archive.compressedBytes > MAX_ARCHIVE_DOWNLOAD_BYTES}
        onClick={() => void action.run(signal => downloadLogFile(`${LOGS}/archives/${encodeURIComponent(archive.id)}/download`, `logs-${archive.id}.ndjson.gz`, signal), t('operationalLogs.downloadStarted', 'Download handed to the browser.'))}><Download size={15} />{t('operationalLogs.download', 'Download')}</button>
    </article>)}</>}
    {action.busy && <ReadNotice loading />}
    {historyDate && <section className="oplog-detail"><div className="oplog-row"><h3>{t('operationalLogs.readHistory', 'Read date history')} · {historyDate}</h3><button type="button" className="oplog-button" onClick={() => setHistoryDate('')}>{t('common.close', 'Close')}</button></div><ReadNotice {...history} />{history.data !== undefined && <Json value={history.data} />}</section>}
  </div>;
}
