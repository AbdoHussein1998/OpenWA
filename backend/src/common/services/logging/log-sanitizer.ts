/** Fail-closed metadata sanitizer. The same sanitized entry is routed to BOTH sinks. */
import type { StructuredLogError } from './log-entry.interface';
import { CANONICAL_LOG_KEYS } from './log-event-types';
import { getErrorCauseMaxDepth, getMetadataMaxDepth, getStackMaxBytes } from './logging-settings';

const SECRET_KEY = /password|passwd|secret|token|api[-_]?key|authorization|credential|private[-_]?key|cookie|qr|pairing|auth[-_]?data|session[-_]?data|profile|proxy[-_]?url|body|payload|attachment|media|image|content|text|headers|screenshot|raw|cdp[-_]?url|websocket[-_]?url/i;
const SAFE_ID_KEY = /^(sessionId|messageId|webhookId|deliveryId|requestId|correlationId|incidentId|connectionAttemptId|engineGenerationId|actorId|userId|jobId|attemptId|eventId|proxyId|batchId|tenantId|sessionName|operationId|parentOperationId|browserInstanceId|browserProviderId|providerId|installationId|verificationId|testRunId|switchId)$/;
const SAFE_TEXT_KEY = /^(action|operation|eventType|source|status|actorType|host|reason|reasonCode|observedReason|suspectedCause|confirmedCause|previousStatus|previousBroadcastStatus|nextStatus|proxyScheme|launchStrategy|stageSource|stage|engine|engineType|type|method|route|queue|dependency|installationSource|deliveryMode|switchId|code|errorCode|category|state|result|phase|browserType|browserVersion|pluginVersion|version|platform|signal)$/;
const SAFE_DIAGNOSTIC_TOKEN = /^(providerId|browserProviderId|browserType|browserVersion|pluginVersion|version|platform|signal)$/;
const DIAGNOSTIC_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.+:-]{0,159}$/;
const SAFE_LOGGER_CONTEXT = /^[A-Z][A-Za-z0-9_.-]{0,79}$/;
const SAFE_KEY = /^[A-Za-z_][A-Za-z0-9_.-]{0,95}$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toJSON']);
const MAX_TEXT = 1024;
const MAX_KEYS = 48;
const MAX_NODES = 512;
const MAX_INPUT = 128 * 1024;

/** Byte-bound without splitting a UTF-8 character. */
export function truncateLogBytes(text: string, max: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= max) return text;
  const suffix = '[TRUNCATED]';
  let end = Math.max(0, max - suffix.length);
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8') + suffix;
}

/** Only primitive diagnostic text is accepted. Never invoke arbitrary toString/toJSON. */
export function sanitizeLogText(value: unknown, maxBytes = MAX_TEXT): string {
  let text: string;
  if (typeof value === 'string') text = value;
  else if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') text = String(value);
  else if (value instanceof Error) {
    const message = readField(value, 'message');
    text = typeof message === 'string' ? message : '[UNPRINTABLE]';
  } else return '[UNPRINTABLE]';
  // Omit extreme inputs altogether: truncating before redaction can cut a secret pattern in half.
  if (text.length > MAX_INPUT) return '[OVERSIZED_TEXT_OMITTED]';
  text = text
    .replace(/\b(?:Bearer|Basic)\s+[^\s,'"}\]]+/gi, '[REDACTED_AUTH]')
    .replace(/((?:["']?(?:[A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key|authorization|credential|cookie|private[_-]?key)[A-Za-z0-9_-]*)["']?)\s*[=:]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,'"}\]]+)/gi, '$1[REDACTED]')
    .replace(/\b(?:wss?|https?):\/\/[^\s'"<>]*\/devtools\/[^\s'"<>]*/gi, '[REDACTED_CDP]')
    .replace(/\bwss?:\/\/[^\s'"<>]+/gi, '[REDACTED_WS]')
    .replace(/\b[a-z][a-z\d+.-]*:\/\/[^\s'"<>]+/gi, url => url.replace(/(\/\/)[^/\s]*@/, '$1[REDACTED]@').replace(/[?#].*$/, '?[REDACTED]'))
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED_KEY]')
    .replace(/\b(?:[1234]@[A-Za-z0-9+/=_,-]{24,}|[A-Za-z0-9_-]{140,})\b/g, '[REDACTED_BLOB]')
    .replace(/\beyJ[A-Za-z\d_-]+\.eyJ[A-Za-z\d_-]+\.[A-Za-z\d_-]+\b/g, '[REDACTED_JWT]')
    .replace(/([?&](?:token|key|auth|password|secret|code)=)[^&#\s]+/gi, '$1[REDACTED]')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  return truncateLogBytes(text, maxBytes);
}

/** Read own data descriptors only. Accessors and throwing proxies are omitted. */
function readField(obj: object, key: string): unknown {
  try { return Object.getOwnPropertyDescriptor(obj, key)?.value; } catch { return undefined; }
}

function ownKeys(obj: object): string[] {
  try {
    const keys = Object.keys(obj);
    return [...keys.filter(key => CANONICAL_LOG_KEYS.has(key)), ...keys.filter(key => !CANONICAL_LOG_KEYS.has(key))].slice(0, MAX_KEYS);
  } catch { return []; }
}

export function safeLogError(error: unknown): StructuredLogError {
  const seen = new WeakSet<object>();
  const maxDepth = getErrorCauseMaxDepth();
  // Shared budget prevents a long cause chain from multiplying the stack limit.
  let stackBudget = getStackMaxBytes();
  const serialize = (value: unknown, depth: number): StructuredLogError => {
    if (value === null || typeof value !== 'object') return { name: 'NonErrorThrown', message: sanitizeLogText(value) };
    if (seen.has(value)) return { name: 'CircularCause', truncated: true };
    seen.add(value);
    let defaultName = 'Error';
    try {
      for (const ctor of [TypeError, RangeError, SyntaxError, ReferenceError, URIError, EvalError]) {
        if (value instanceof ctor) { defaultName = ctor.name; break; }
      }
    } catch { /* hostile proxy */ }
    const name = readField(value, 'name');
    const result: StructuredLogError = { name: typeof name === 'string' ? sanitizeLogText(name, 80) : defaultName };
    for (const key of ['code', 'message', 'category'] as const) {
      const part = readField(value, key);
      if (typeof part === 'string' || (key === 'code' && typeof part === 'number' && Number.isFinite(part))) {
        result[key] = sanitizeLogText(part, key === 'message' ? MAX_TEXT : 80);
      }
    }
    const retryable = readField(value, 'retryable');
    if (typeof retryable === 'boolean') result.retryable = retryable;
    if (readField(value, 'truncated') === true) result.truncated = true;
    let stack = readField(value, 'stack');
    // Node 22 exposes native Error.stack as a lazy accessor. Guard its evaluation.
    if (stack === undefined) {
      try { if (value instanceof Error) stack = value.stack; } catch { /* omit poisoned stack */ }
    }
    if (typeof stack === 'string' && stackBudget >= 32) {
      result.stack = sanitizeLogText(stack, stackBudget);
      stackBudget -= Buffer.byteLength(result.stack);
      if (result.stack.endsWith('[TRUNCATED]')) result.truncated = true;
    } else if (typeof stack === 'string') result.truncated = true;
    const cause = readField(value, 'cause');
    if (cause !== undefined) {
      if (depth < maxDepth) result.cause = serialize(cause, depth + 1);
      else result.truncated = true;
    }
    return result;
  };
  try { return serialize(error, 0); } catch { return { name: 'UnserializableError', truncated: true }; }
}

export function sanitizeLogValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  let nodes = MAX_NODES;
  const maxDepth = getMetadataMaxDepth();
  const walk = (item: unknown, d: number, allowText: boolean): unknown => {
    if (--nodes < 0) return '[MAX_NODES]';
    if (item === null || item === undefined || typeof item === 'boolean') return item;
    if (typeof item === 'number') return Number.isFinite(item) ? item : null;
    if (typeof item === 'string') return allowText ? sanitizeLogText(item) : '[TEXT_OMITTED]';
    if (typeof item === 'bigint') return allowText ? truncateLogBytes(String(item), MAX_TEXT) : '[TEXT_OMITTED]';
    if (typeof item !== 'object') return '[OMITTED]';
    if (d >= maxDepth) return '[MAX_DEPTH]';
    if (seen.has(item)) return '[CIRCULAR]';
    seen.add(item);
    try {
      // Arbitrary Error-valued metadata must not bypass the field allowlist.
      if (item instanceof Error) return '[ERROR_OMITTED]';
      if (ArrayBuffer.isView(item) || item instanceof ArrayBuffer) return '[BINARY_OMITTED]';
      if (Array.isArray(item)) {
        const out: unknown[] = [];
        const length = Math.min(item.length, 24);
        for (let i = 0; i < length && nodes > 0; i++) out.push(walk(readField(item, String(i)), d + 1, false));
        return out;
      }
      const out: Record<string, unknown> = {};
      for (const key of ownKeys(item)) {
        if (nodes <= 0) break;
        if (!SAFE_KEY.test(key) || UNSAFE_KEYS.has(key)) continue;
        const v = readField(item, key);
        if (d === 0 && key === 'context' && typeof v === 'string' && SAFE_LOGGER_CONTEXT.test(v)) out[key] = v;
        else if (SECRET_KEY.test(key)) out[key] = '[REDACTED]';
        else if (SAFE_DIAGNOSTIC_TOKEN.test(key) && typeof v === 'string' && !DIAGNOSTIC_TOKEN.test(v)) out[key] = '[TEXT_OMITTED]';
        else out[key] = walk(v, d + 1, SAFE_ID_KEY.test(key) || SAFE_TEXT_KEY.test(key));
      }
      return out;
    } catch { return '[OMITTED]'; }
    finally { seen.delete(item); }
  };
  return walk(value, depth, true);
}

export function sanitizeLogMetadata(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object') return {};
  const cleaned = sanitizeLogValue(value);
  const out = cleaned && !Array.isArray(cleaned) && typeof cleaned === 'object' ? cleaned as Record<string, unknown> : {};
  const error = readField(value, 'error');
  const trace = readField(value, 'trace');
  if (error !== undefined) out.error = safeLogError(error);
  if (typeof trace === 'string') out.trace = sanitizeLogText(trace, getStackMaxBytes());
  else delete out.trace;
  return out;
}
