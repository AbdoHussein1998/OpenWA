import { requestResponse } from './api';

export const LOGS = '/infra/logs'; // API_BASE_URL already includes /api.
export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'verbose', 'trace'] as const;
export const FILTER_FIELDS = ['sessionId', 'correlationId', 'requestId', 'operationId', 'engineGenerationId',
  'connectionAttemptId', 'browserInstanceId', 'browserProviderId', 'installationId', 'proxyId', 'jobId',
  'eventType', 'incidentId', 'errorCode', 'component', 'bootId', 'status'] as const;
export const DIAGNOSTIC_SCOPES = ['sessionId', 'browserProviderId', 'component', 'engineType', 'installationId'] as const;
export const EXPORT_SCOPES = ['incidentId', 'sessionId', 'correlationId', 'installationId'] as const;
export type FilterField = typeof FILTER_FIELDS[number];
export type DiagnosticScope = typeof DIAGNOSTIC_SCOPES[number] | 'global';
export type ExportScope = typeof EXPORT_SCOPES[number];
export type QueryParams = Record<string, string | undefined>;
export interface Coverage { completeness?: string; issues?: string[] }
export interface LogEvent {
  eventId: string; timestamp: string; level: string; component?: string; context?: string;
  eventType?: string; message?: string; sessionId?: string; incidentIds?: string[];
  [key: string]: unknown;
}
export interface LogPage { events: LogEvent[]; nextCursor: string | null; coverage: Coverage; from: string; to: string }
export interface Incident {
  incidentId: string; category: string; severity: string; status: string; sessionId?: string;
  openedAt: string; lastObservedAt: string; resolvedAt?: string; occurrenceCount: number;
  recoveryAttempts: number; observedRecoveryMs?: number; partial: boolean;
  observedReason: string; resolution?: string; confirmedCause: string | null; suspectedCause: string | null;
}
export interface IncidentPage { incidents: Incident[]; nextCursor: string | null; coverage: Coverage }
export interface IncidentDetail { incident: Incident; evidence: unknown[]; evidenceTruncated: boolean; coverage: Coverage }
export interface Archive { id: string; dateUtc: string; instanceId: string; entryCount: number; compressedBytes: number; completedAt: string | null }
export interface DiagnosticOverride { id: string; scope: DiagnosticScope; value?: string; expiresAt: string; durationMinutes: number }
export interface Diagnostics {
  enabled: boolean; allowGlobal: boolean; active: DiagnosticOverride[]; processId: number;
  flightRecorder: { enabled: boolean; bufferedEvents: number; bufferedBytes: number; evictedEvents: number; replayAttemptedEvents: number };
}
export interface Stats { countedEvents: number; truncated: boolean; byLevel: Record<string, number>; hourly: Array<{hour: string; count: number}>; coverage: Coverage; from: string; to: string }
export interface LogStatus {
  retentionDays: number; archiveLevel: string; consoleLevel: string; writerFailed: boolean;
  droppedEvents: number; backlogBytes: number; archiveCatalogAvailable: boolean;
  failureReason: string | null; lastArchiveAt: string | null; storage?: Record<string, unknown>;
  writer?: { queueBytes: number; queueCapacityBytes: number; queuedEvents: number; writeFailures: number; [key: string]: unknown };
  lastCleanupAt?: string | null;
  hotStorage?: Coverage & { stream?: {
    mode: 'disabled' | 'websocket' | 'polling' | 'reconnecting'; connected: boolean; pendingRecords: number;
    pendingBytes: number; inFlight: number; latencyMs: number | null; lastAckAt: string | null;
    reconnects: number; recovery: boolean;
  }; available: boolean; enabled: boolean; retentionHours: number; scanAgeMs: number | null; [key: string]: unknown };
}
export function queryPath(path: string, params: QueryParams = {}): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== '') query.set(key, value);
  return path + (query.size ? `?${query}` : '');
}
export function explorerQuery(level: string, field: FilterField, value: string): QueryParams {
  return { range: '24h', limit: '50', level, [field]: value.trim() };
}
export async function getLogJson<T>(path: string, signal: AbortSignal): Promise<T> {
  const res = await requestResponse(path, { signal, headers: { Accept: 'application/json' }, cache: 'no-store' });
  if (!res.headers.get('content-type')?.includes('application/json')) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error('Unexpected logging API response');
  }
  return await res.json() as T;
}
export async function changeDiagnostic(method: 'POST' | 'DELETE', signal: AbortSignal, input: {scope: DiagnosticScope; value?: string; durationMinutes: number} | string): Promise<void> {
  if (method === 'DELETE' && typeof input === 'string') {
    await requestResponse(`${LOGS}/diagnostics/${encodeURIComponent(input)}`, { method, signal });
  } else if (method === 'POST' && typeof input !== 'string') {
    const res = await requestResponse(`${LOGS}/diagnostics`, { method, signal, body: JSON.stringify(input) });
    await res.json();
  } else throw new Error('Invalid diagnostic operation');
}

export interface StreamFrame { kind: string; data: unknown }
const FRAME_LIMIT = 512 * 1024;
/** Parse fragmented UTF-8 frames; the server emits LF, proxies may emit CRLF. */
export async function consumeLogStream(response: Response, signal: AbortSignal, receive: (frame: StreamFrame) => void): Promise<void> {
  if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Live stream unavailable');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) break;
      pending += decoder.decode(value, { stream: true });
      let match: RegExpExecArray | null;
      while ((match = /\r?\n\r?\n/.exec(pending))) {
        if (match.index > FRAME_LIMIT) throw new Error('Live frame too large');
        const frame = pending.slice(0, match.index);
        pending = pending.slice(match.index + match[0].length);
        let kind = '';
        const data: string[] = [];
        for (const line of frame.split(/\r?\n/)) {
          if (line.startsWith('event:')) kind = line.slice(6).trim();
          if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        }
        if (!kind || !data.length) continue;
        if (signal.aborted) return;
        receive({ kind, data: JSON.parse(data.join('\n')) as unknown });
        if (kind === 'gap' || kind === 'end') return;
      }
      if (pending.length > FRAME_LIMIT) throw new Error('Live frame too large');
    }
    if (!signal.aborted) throw new Error('Live stream disconnected without an end event');
  } finally {
    signal.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
export async function readLive(signal: AbortSignal, receive: (frame: StreamFrame) => void): Promise<void> {
  const response = await requestResponse(`${LOGS}/stream`, { signal, headers: { Accept: 'text/event-stream' }, cache: 'no-store' });
  await consumeLogStream(response, signal, receive);
}
export function appendLiveEvent(rows: LogEvent[], candidate: unknown): LogEvent[] {
  if (!candidate || typeof candidate !== 'object') return rows;
  const event = candidate as Partial<LogEvent>;
  if (typeof event.eventId !== 'string' || typeof event.timestamp !== 'string' || typeof event.level !== 'string') return rows;
  return rows.some(row => row.eventId === event.eventId) ? rows : [event as LogEvent, ...rows].slice(0, 200);
}

export const MAX_ARCHIVE_DOWNLOAD_BYTES = 128 * 1024 * 1024;
/** Read no more than the client-side budget, including when Content-Length is absent. */
export async function boundedBlob(response: Response, signal: AbortSignal, maxBytes: number, contentType: string): Promise<Blob> {
  const size = Number(response.headers.get('content-length'));
  const actualType = response.headers.get('content-type')?.split(';')[0].trim();
  if (!response.ok || !response.body || (actualType !== contentType && actualType !== 'application/octet-stream')) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Unexpected download response');
  }
  if (size > maxBytes) {
    await response.body.cancel().catch(() => undefined);
    throw new Error('Download exceeds the browser size limit');
  }
  const reader = response.body.getReader();
  const parts: ArrayBuffer[] = [];
  let total = 0;
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error('Download exceeds the browser size limit');
      const copy = new Uint8Array(value.byteLength); copy.set(value); parts.push(copy.buffer);
    }
    signal.throwIfAborted();
    return new Blob(parts, { type: contentType });
  } finally {
    signal.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
export async function downloadLogFile(path: string, filename: string, signal: AbortSignal, support?: {scope: ExportScope; value: string}): Promise<void> {
  const type = support ? 'application/zip' : 'application/gzip';
  const res = await requestResponse(path, { signal, cache: 'no-store', headers: { Accept: type }, ...(support ? { method: 'POST', body: JSON.stringify(support) } : {}) });
  const blob = await boundedBlob(res, signal, support ? 4 * 1024 * 1024 : MAX_ARCHIVE_DOWNLOAD_BYTES, type);
  signal.throwIfAborted();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url; link.download = filename; document.body.append(link);
  try { link.click(); } finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
}
