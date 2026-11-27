import { Injectable, LoggerService as NestLoggerService, Scope } from '@nestjs/common';
import { getRequestActor, getRequestId } from './request-context';
import { randomUUID } from 'node:crypto';
import { applicationLogWriter, emergencyLog } from './logging/log-writer';
import { AppLogLevel, ApplicationLogEntry, ApplicationLogEntryV2, LogSource, isLevelEnabled, LOG_LEVEL_ORDER } from './logging/log-entry.interface';
import { sanitizeLogMetadata, sanitizeLogText } from './logging/log-sanitizer';
import { getStorageLevel } from './logging/logging-settings';
import { CANONICAL_LOG_KEYS, LEGACY_LOG_EVENT_TYPE, LOG_IDENTIFIER, LOG_EVENT_NAME } from './logging/log-event-types';
import { boundLogEntry } from './logging/log-entry-budget';
import { getOperationalLogContext, runWithLogOperation, safeOperationalId } from './logging/log-context';

import { logDiagnostics } from './logging/log-diagnostics';
import { logFlightRecorder } from './logging/log-flight-recorder';

let sequenceNumber = 0;

// Do not evaluate caller-owned getters merely to construct logging metadata.
function ownLogDetails(value: unknown): LogContext {
  try {
    if (!value || typeof value !== 'object') return {};
    const keys = Object.keys(value);
    const selected = [...keys.filter(key => CANONICAL_LOG_KEYS.has(key)), ...keys.filter(key => !CANONICAL_LOG_KEYS.has(key))].slice(0, 48);
    return Object.fromEntries(selected.flatMap(key => {
      const d = Object.getOwnPropertyDescriptor(value, key);
      return d && 'value' in d ? [[key, d.value]] : [];
    }));
  } catch { return {}; }
}

function identifier(value: unknown): string | undefined {
  if (typeof value !== 'string' || !LOG_IDENTIFIER.test(value)) return undefined;
  const safe = sanitizeLogText(value);
  return safe === value ? safe : undefined;
}

export enum LogLevel {
  FATAL = 'fatal',
  ERROR = 'error',
  WARN = 'warn',
  INFO = 'info',
  DEBUG = 'debug',
  VERBOSE = 'verbose',
  TRACE = 'trace',
}

export enum LogFormat {
  JSON = 'json',
  PRETTY = 'pretty',
}

export interface LogContext {
  sessionId?: string;
  messageId?: string;
  webhookId?: string;
  action?: string;
  duration?: number;
  [key: string]: unknown;
}

// ANSI color codes — mirrors the palette NestJS's built-in ConsoleLogger uses so our
// pretty output blends in with the framework's own `[Nest] … LOG [Context]` lines.
const ANSI = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
} as const;

const LEVEL_COLOR: Record<LogLevel, string> = {
  [LogLevel.FATAL]: ANSI.red,
  [LogLevel.ERROR]: ANSI.red,
  [LogLevel.WARN]: ANSI.yellow,
  [LogLevel.INFO]: ANSI.green,
  [LogLevel.DEBUG]: ANSI.magenta,
  [LogLevel.VERBOSE]: ANSI.cyan,
  [LogLevel.TRACE]: ANSI.dim,
};

// NestJS prints `info` as `LOG`; match its labels so both log sources line up.
const LEVEL_LABEL: Record<LogLevel, string> = {
  [LogLevel.FATAL]: 'FATAL',
  [LogLevel.ERROR]: 'ERROR',
  [LogLevel.WARN]: 'WARN',
  [LogLevel.INFO]: 'LOG',
  [LogLevel.DEBUG]: 'DEBUG',
  [LogLevel.VERBOSE]: 'VERBOSE',
  [LogLevel.TRACE]: 'TRACE',
};

// Keys that are rendered in the line prefix rather than the trailing metadata.
const STRUCTURAL_KEYS = new Set(['timestamp', 'level', 'context', 'message', 'trace', 'error', 'metadata']);

@Injectable({ scope: Scope.TRANSIENT })
export class LoggerService implements NestLoggerService {
  private context: string = 'Application';
  private static logLevel: LogLevel = LogLevel.INFO;
  private static logFormat: LogFormat | null = null;

  static setLogLevel(level: LogLevel): void {
    if (LOG_LEVEL_ORDER.includes(level)) LoggerService.logLevel = level;
  }

  static getLogLevel(): LogLevel { return LoggerService.logLevel; }

  // Explicitly pin the output format. When unset, the format is resolved from
  // LOG_FORMAT / TTY detection (see resolveFormat).
  static setLogFormat(format: LogFormat | null): void {
    LoggerService.logFormat = format;
  }

  setContext(context: string): void {
    this.context = context;
  }

  log(message: string, context?: string | LogContext): void {
    this.writeLog(LogLevel.INFO, message, context);
  }

  error(message: string, trace?: string, context?: string | LogContext): void {
    const ctx = typeof context === 'string' ? { context } : ownLogDetails(context);
    this.writeLog(LogLevel.ERROR, message, { ...ctx, trace });
  }

  warn(message: string, context?: string | LogContext): void {
    this.writeLog(LogLevel.WARN, message, context);
  }

  debug(message: string, context?: string | LogContext): void {
    this.writeLog(LogLevel.DEBUG, message, context);
  }

  verbose(message: string, context?: string | LogContext): void {
    this.writeLog(LogLevel.VERBOSE, message, context);
  }

  trace(message: string, context?: string | LogContext): void {
    this.writeLog(LogLevel.TRACE, message, context);
  }

  fatal(message: string, context?: string | LogContext): void {
    this.writeLog(LogLevel.FATAL, message, context);
  }

  /** Emit an explicit causality event; all field values pass through mandatory sanitization. */
  event(level: LogLevel, eventType: string, operation: string, message: string, details: LogContext = {}): void {
    this.writeLog(level, message, { ...ownLogDetails(details), eventType, operation });
  }

  /** For meaningful async business operations. Does not change the original result or throw behavior. */
  async withOperation<T>(operation: string, execute: () => Promise<T>, details: LogContext = {}): Promise<T> {
    const explicit = ownLogDetails(details);
    return runWithLogOperation({ sessionId: safeOperationalId(explicit.sessionId),
      correlationId: safeOperationalId(explicit.correlationId),
      connectionAttemptId: safeOperationalId(explicit.connectionAttemptId),
      engineGenerationId: safeOperationalId(explicit.engineGenerationId),
      browserInstanceId: safeOperationalId(explicit.browserInstanceId),
      browserProviderId: safeOperationalId(explicit.browserProviderId),
      incidentId: safeOperationalId(explicit.incidentId), proxyId: safeOperationalId(explicit.proxyId),
      jobId: safeOperationalId(explicit.jobId), installationId: safeOperationalId(explicit.installationId) }, async () => {
      const started = Date.now();
      this.event(LogLevel.DEBUG, 'operation.started', operation, 'Operation started', { ...explicit, status: 'started' });
      try {
        const result = await execute();
        this.event(LogLevel.DEBUG, 'operation.succeeded', operation, 'Operation succeeded',
          { ...explicit, status: 'succeeded', elapsedMs: Date.now() - started });
        return result;
      } catch (error) {
        this.event(LogLevel.ERROR, 'operation.failed', operation, 'Operation failed',
          { ...explicit, status: 'failed', elapsedMs: Date.now() - started, error });
        throw error;
      }
    });
  }

  private writeLog(level: LogLevel, message: string, context?: string | LogContext): void {
    try {
      if (!LOG_LEVEL_ORDER.includes(level)) return;
      const storageEnabled = isLevelEnabled(level, getStorageLevel());
      const consoleEnabled = this.shouldLog(level);
      if (!storageEnabled && !consoleEnabled && !logDiagnostics.hasActive() && !logFlightRecorder.enabled()) return;
      const data = typeof context === 'object' && context !== null ? sanitizeLogMetadata(context) : {};
      const name = typeof context === 'string' ? context : this.context;
      const operational = getOperationalLogContext();
      const actor = operational?.detached ? undefined : getRequestActor();
      const requestId = operational?.detached ? undefined : identifier(getRequestId());
      const actorId = identifier(actor?.apiKeyId);
      const source: LogSource = name === 'HttpAccess' ? 'http'
        : typeof data.eventType === 'string' && data.eventType.startsWith('job.') ? 'job'
        : /controller|guard|interceptor/i.test(name) && requestId ? 'http'
        : /webhook/i.test(name) ? 'webhook'
        : /browser|puppeteer|chromium/i.test(name) ? 'browser'
        : /engine|baileys|wwebjs|session/i.test(name) ? 'engine'
        : /automation/i.test(name) ? 'automation' : /mcp/i.test(name) ? 'mcp'
        : /infra|docker/i.test(name) ? 'infra' : 'application';
      const safeContext = sanitizeLogText(name, 120);
      const eventName = typeof data.eventType === 'string' && LOG_EVENT_NAME.test(data.eventType)
        ? data.eventType : LEGACY_LOG_EVENT_TYPE;
      const legacyFields = Object.fromEntries(Object.entries(data).filter(([key]) => !CANONICAL_LOG_KEYS.has(key)));
      const structured: ApplicationLogEntryV2 = {
        schemaVersion: 2, sequenceNumber: ++sequenceNumber, processId: process.pid,
        eventId: randomUUID(), timestamp: new Date().toISOString(), level,
        context: safeContext, component: safeContext, message: sanitizeLogText(message), source,
        eventType: eventName,
        instanceId: applicationLogWriter.instanceId, bootId: applicationLogWriter.bootId,
        ...(requestId ? { requestId } : {}),
        ...(actorId ? { actorType: 'api_key' as const, actorId }
          : ['user', 'api_key', 'automation', 'system', 'remote', 'unknown'].includes(String(data.actorType))
            ? { actorType: data.actorType as ApplicationLogEntry['actorType'] } : {}),
        ...(typeof data.elapsedMs === 'number' && Number.isFinite(data.elapsedMs) && data.elapsedMs >= 0 ? { elapsedMs: data.elapsedMs } : {}),
        ...(data.status === 'started' || data.status === 'succeeded' || data.status === 'failed' || data.status === 'skipped'
          ? { status: data.status } : {}),
        metadata: legacyFields,
      };
      for (const key of ['operationId', 'parentOperationId', 'sessionId', 'connectionAttemptId',
        'engineGenerationId', 'incidentId', 'correlationId', 'browserInstanceId', 'browserProviderId',
        'proxyId', 'jobId', 'installationId'] as const) {
        const value = identifier(operational?.[key]) ?? identifier(data[key]);
        if (value) structured[key] = value;
      }
      for (const key of ['operation', 'reasonCode', 'engineType', 'browserVersion'] as const) {
        const value = data[key];
        if (typeof value === 'string' && value.length && !value.startsWith('[')) structured[key] = sanitizeLogText(value, 160);
      }
      if (typeof data.browserPid === 'number' && Number.isSafeInteger(data.browserPid) && data.browserPid > 0) structured.browserPid = data.browserPid;
      if (data.error && typeof data.error === 'object') structured.error = data.error as ApplicationLogEntry['error'];
      if (typeof data.trace === 'string' && data.trace) {
        structured.trace = data.trace; // legacy consumer compatibility
        if (!structured.error) structured.error = { name: 'Error', stack: data.trace };
        else if (!structured.error.stack) structured.error = { ...structured.error, stack: data.trace };
      }
      const entry = boundLogEntry({ ...legacyFields, ...structured });
      if (storageEnabled) applicationLogWriter.write(entry);
      else if (logDiagnostics.matches(entry)) applicationLogWriter.write(boundLogEntry({...entry,metadata:{...entry.metadata,diagnosticOverride:true}}));
      else logFlightRecorder.capture(entry);
      // Persist the triggering event first; replay retains original identities and timestamps.
      for (const prior of logFlightRecorder.drainForFailure(entry)) applicationLogWriter.write(prior);
      if (!consoleEnabled) return;
      const output = LoggerService.resolveFormat() === LogFormat.PRETTY
        ? this.formatPretty(level, entry as unknown as Record<string, unknown>)
        : JSON.stringify(entry);
      if (level === LogLevel.ERROR || level === LogLevel.FATAL) console.error(output);
      else if (level === LogLevel.WARN) console.warn(output);
      else console.log(output);
    } catch {
      // Never cause an application error while attempting to log an application error.
      emergencyLog('logger_normalize_failed');
    }
  }

  // Render a single entry as a human-readable line in the same shape NestJS's ConsoleLogger uses
  // (so it lines up with the framework's own output), but tagged honestly as [al-hakim]:
  //   [al-hakim] 1896  - 25/06/2026, 4:59:22 PM     LOG [ApiKeyAuthenticator] API Docs: … sessionId=abc
  private formatPretty(level: LogLevel, entry: Record<string, unknown>): string {
    const useColor = LoggerService.colorEnabled();
    const paint = (code: string, text: string): string => (useColor ? `${code}${text}${ANSI.reset}` : text);

    const levelColor = LEVEL_COLOR[level];
    const label = LEVEL_LABEL[level].padStart(7);
    const timestamp = new Date(String(entry.timestamp)).toLocaleString();
    const contextName = String(entry.context);
    const message = String(entry.message);

    // Trailing structured metadata (sessionId, action, duration, …) shown dimmed as key=value pairs.
    const formatValue = (value: unknown): string => (typeof value === 'string' ? value : (JSON.stringify(value) ?? ''));
    const meta = Object.entries(entry)
      .filter(([key, value]) => !STRUCTURAL_KEYS.has(key) && value !== undefined)
      .map(([key, value]) => `${key}=${formatValue(value)}`)
      .join(' ');

    let line =
      `${paint(levelColor, `[al-hakim] ${process.pid}  -`)} ${timestamp} ` +
      `${paint(levelColor, label)} ${paint(ANSI.yellow, `[${contextName}]`)} ${paint(levelColor, message)}`;

    if (meta) {
      line += ` ${paint(ANSI.dim, meta)}`;
    }

    const error = entry.error as { stack?: string } | undefined;
    if (error?.stack) line += `\n${paint(levelColor, error.stack)}`;

    return line;
  }

  private static resolveFormat(): LogFormat {
    if (LoggerService.logFormat) return LoggerService.logFormat;

    const explicit = process.env.LOG_FORMAT?.trim().toLowerCase();
    if (explicit === LogFormat.JSON || explicit === LogFormat.PRETTY) {
      return explicit;
    }

    // No explicit choice: structured JSON in production (containers, log aggregators),
    // human-readable pretty everywhere else. This mirrors NestJS's own logger, which
    // always prints its text format — and unlike a TTY check it stays correct when
    // stdout is piped through a dev runner (e.g. `concurrently` in `npm run dev`).
    return process.env.NODE_ENV === 'production' ? LogFormat.JSON : LogFormat.PRETTY;
  }

  private static colorEnabled(): boolean {
    // Honor the de-facto NO_COLOR / FORCE_COLOR conventions; otherwise colorize only a real TTY.
    if (process.env.NO_COLOR) return false;
    if (process.env.FORCE_COLOR) return true;
    return Boolean(process.stdout.isTTY);
  }

  private shouldLog(level: LogLevel): boolean {
    return isLevelEnabled(level as AppLogLevel, LoggerService.logLevel as AppLogLevel);
  }
}

// Create a factory for easy instantiation
export function createLogger(context: string): LoggerService {
  const logger = new LoggerService();
  logger.setContext(context);
  return logger;
}
