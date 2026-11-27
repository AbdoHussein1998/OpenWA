import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { LOG_IDENTIFIER } from './log-event-types';
import { sanitizeLogText } from './log-sanitizer';

/** Logging-only context. Never carries credentials, payloads, or audit actor objects. */
export interface OperationalLogContext {
  correlationId: string;
  operationId?: string;
  parentOperationId?: string;
  sessionId?: string;
  connectionAttemptId?: string;
  engineGenerationId?: string;
  browserInstanceId?: string;
  browserProviderId?: string;
  incidentId?: string;
  proxyId?: string;
  jobId?: string;
  installationId?: string;
  /** Detached work must not be attributed to the request that happens to invoke it. */
  detached?: boolean;
}

const storage = new AsyncLocalStorage<Readonly<OperationalLogContext>>();
const keys = ['correlationId', 'operationId', 'parentOperationId', 'sessionId', 'connectionAttemptId',
  'engineGenerationId', 'browserInstanceId', 'browserProviderId', 'incidentId', 'proxyId', 'jobId', 'installationId'] as const;

export function safeOperationalId(value: unknown): string | undefined {
  return typeof value === 'string' && LOG_IDENTIFIER.test(value) && sanitizeLogText(value) === value ? value : undefined;
}

/** Read own data properties only. Unknown fields (including actors) are never copied. */
function validated(value: unknown): Partial<OperationalLogContext> {
  const result: Partial<OperationalLogContext> = {};
  if (!value || typeof value !== 'object') return result;
  try {
    for (const key of keys) {
      const d = Object.getOwnPropertyDescriptor(value, key);
      const id = d && 'value' in d ? safeOperationalId(d.value) : undefined;
      if (id) result[key] = id;
    }
  } catch { return {}; }
  return result;
}

export function getOperationalLogContext(): Readonly<OperationalLogContext> | undefined {
  return storage.getStore();
}

/** Fresh root: do not inherit another session or a caller's operation identity. */
export function runWithLogRoot<T>(details: Partial<OperationalLogContext>, fn: () => T): T {
  const safe = validated(details);
  return storage.run(Object.freeze({ ...safe, correlationId: safe.correlationId ?? randomUUID(),
    detached: details.detached === true }), fn);
}

/** Child operation: preserves correlation, replaces operation id, and returns the original value/promise. */
export function runWithLogOperation<T>(details: Partial<OperationalLogContext>, fn: () => T): T {
  const current = storage.getStore();
  const safe = validated(details);
  const sessionChanged = !!(current?.sessionId && safe.sessionId && current.sessionId !== safe.sessionId);
  const base = sessionChanged ? { correlationId: current!.correlationId, detached: current!.detached } : current;
  // Explicit new generations/attempts must never inherit a retired browser identity.
  const generationChanged = !!(safe.engineGenerationId && safe.engineGenerationId !== current?.engineGenerationId);
  const next = { ...base, ...safe, correlationId: base?.correlationId ?? safe.correlationId ?? randomUUID(),
    operationId: randomUUID(), parentOperationId: sessionChanged ? undefined : current?.operationId,
    detached: current?.detached === true || details.detached === true };
  if (generationChanged) next.connectionAttemptId = safe.connectionAttemptId;
  if (generationChanged || (safe.connectionAttemptId && safe.connectionAttemptId !== current?.connectionAttemptId)) {
    next.browserInstanceId = safe.browserInstanceId;
    next.browserProviderId = safe.browserProviderId;
  }
  return storage.run(Object.freeze(next), fn);
}

/** Snapshot a runtime callback at registration, not invocation. No async wrapper or promise adoption. */
export function bindOperationalCallback<F extends (...args: any[]) => any>(fn: F,
  details: Partial<OperationalLogContext> = {}, freshWorkflow = false, inheritRuntime = false): F {
  const saved = { ...storage.getStore(), ...validated(details), detached: true };
  const correlationId = saved.correlationId ?? randomUUID();
  return function (this: unknown, ...args: Parameters<F>): ReturnType<F> {
    const active = storage.getStore();
    // A more precise browser/socket scope may call the engine's generic callback table.
    // Only inherit its runtime identity when the session AND engine generation match.
    const sameEngine = inheritRuntime && active && saved.engineGenerationId && active.engineGenerationId === saved.engineGenerationId &&
      saved.sessionId === active.sessionId;
    const runtime = sameEngine ? { connectionAttemptId: active.connectionAttemptId ?? saved.connectionAttemptId,
      browserInstanceId: active.browserInstanceId ?? saved.browserInstanceId,
      browserProviderId: active.browserProviderId ?? saved.browserProviderId } : {};
    return runWithLogRoot({ ...saved, ...runtime,
      correlationId: freshWorkflow ? randomUUID() : correlationId,
      operationId: randomUUID(), parentOperationId: freshWorkflow ? undefined : (sameEngine ? active.operationId : saved.operationId),
      detached: true }, () => fn.apply(this, args));
  } as F;
}

/** Only these two safe identifiers cross Redis; never serialize the full context. */
export interface QueuedLogContext { correlationId: string; parentOperationId?: string }
export function captureQueuedLogContext(): QueuedLogContext | undefined {
  const current = storage.getStore();
  return current ? { correlationId: current.correlationId, ...(current.operationId ? { parentOperationId: current.operationId } : {}) } : undefined;
}

/** Stable fallback for pre-upgrade jobs and retries. Queue namespace prevents collisions. */
export function runWithJobLogContext<T>(queue: string, jobId: unknown, sessionId: unknown,
  carrier: unknown, fn: () => T): T {
  const safe = validated(carrier);
  const id = safeOperationalId(jobId);
  const correlationId = safe.correlationId ?? (id ? createHash('sha256').update(queue + '\0' + id).digest('hex') : randomUUID());
  return runWithLogRoot({ correlationId, parentOperationId: safe.parentOperationId, operationId: randomUUID(),
    jobId: id, sessionId: safeOperationalId(sessionId), detached: true }, fn);
}
