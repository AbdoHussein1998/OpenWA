import { performance } from 'node:perf_hooks';
import { LogLevel, type LogContext } from '../logger.service';
import { lifecycleEvent, type LifecycleLogger } from './log-lifecycle';
import { runWithLogRoot, safeOperationalId } from './log-context';
import type { BrowserInstallJob } from '../../../engine/browser/package-store/browser-install-job';

/** Only explicitly controlled codes; never serialize arbitrary network exceptions. */
export function networkFailureCode(error: unknown): string {
  try {
    const code = error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'code')?.value : undefined;
    if (typeof code === 'string' && ['ETIMEDOUT','ECONNRESET','ECONNREFUSED','EPIPE','ENOTFOUND','EAI_AGAIN','ENETUNREACH','EHOSTUNREACH','SQLITE_BUSY','SQLITE_LOCKED','SQLITE_FULL'].includes(code)) return code;
  } catch { /* unknown */ }
  return 'OPERATION_REJECTED';
}

/** Observe worker invocation, not BullMQ's subsequent durable acknowledgement/retry decision. */
export async function observeJobAttempt<T>(logger: LifecycleLogger, queue: string, job: { attemptsMade: number; opts?: { attempts?: number } }, execute: () => Promise<T>): Promise<T> {
  const details = { queue, attempt: job.attemptsMade + 1, maxAttempts: job.opts?.attempts };
  const start = performance.now();
  lifecycleEvent(logger, LogLevel.INFO, 'job.attempt.started', 'processJob', 'Job processor started', { ...details, status: 'started' });
  try {
    const result = await execute();
    lifecycleEvent(logger, LogLevel.INFO, 'job.attempt.returned', 'processJob', 'Job processor returned', { ...details, status: 'succeeded', elapsedMs: performance.now() - start });
    return result;
  } catch (error) {
    lifecycleEvent(logger, LogLevel.ERROR, 'job.attempt.failed', 'processJob', 'Job processor rejected', { ...details, status: 'failed', elapsedMs: performance.now() - start, reasonCode: networkFailureCode(error), retryBudgetRemaining: details.maxAttempts === undefined ? undefined : details.attempt < Math.max(1, details.maxAttempts) });
    throw error;
  }
}

/** Fixed-cardinality dependency transition reporter, never logs raw client errors. */
export function dependencyObserver(logger: LifecycleLogger, dependency: string) {
  let last: string | undefined;
  return (state: 'up' | 'down' | 'connecting' | 'error_observed', reasonCode?: string, elapsedMs?: number) => {
    if (state === last) return;
    const previousStatus = last;
    last = state;
    runWithLogRoot({ detached: true }, () => lifecycleEvent(logger, state === 'down' || state === 'error_observed' ? LogLevel.WARN : LogLevel.INFO,
      'infra.dependency.state_changed', 'observeDependency', 'Dependency state observed', { dependency, previousStatus, nextStatus: state, reasonCode, elapsedMs }));
  };
}

/** Persisted journal stage only, no progress callbacks or package contents. */
export function installationStage(logger: LifecycleLogger, job: Pick<BrowserInstallJob, 'id' | 'package' | 'state' | 'source' | 'revision' | 'progressPercent' | 'failureCode' | 'readiness'>, previousStatus?: string) {
  if (job.state === previousStatus) return;
  const failed = job.state === 'failed' || job.state === 'recovery-required';
  const reasonCode = job.failureCode ?? (job.state === 'blocked' ? job.readiness?.blockers[0] : undefined);
  const details: LogContext = { installationId: safeOperationalId(job.id), browserProviderId: safeOperationalId(job.package.providerId), pluginVersion: job.package.version,
    previousStatus, nextStatus: job.state, stage: job.state, installationSource: job.source, revision: job.revision, progressPercent: job.progressPercent,
    ...(reasonCode && /^[A-Z][A-Z0-9_]{2,63}$/.test(reasonCode) ? { reasonCode } : {}),
    ...(failed ? { status: 'failed' } : (job.state === 'complete' || job.state === 'ready') ? { status: 'succeeded' } : {}) };
  // An install ID is the stable join key even across recovery or cancellation requests.
  lifecycleEvent(logger, failed ? LogLevel.ERROR : job.state === 'blocked' ? LogLevel.WARN : LogLevel.INFO, 'browser.install.state_changed', 'installPackage', 'Installation journal state persisted', details);
}

/** Network response evidence is separate from subsequent bookkeeping/hooks. */
export async function observeWebhookExchange<T extends { status: number }>(logger: LifecycleLogger, details: LogContext, execute: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    const result = await execute();
    lifecycleEvent(logger, LogLevel.INFO, 'webhook.http.succeeded', 'deliverWebhook', 'Webhook receiver returned success', { ...details, statusCode: result.status, elapsedMs: performance.now()-start, status: 'succeeded' });
    return result;
  } catch (error) {
    let statusCode: number | undefined;
    try {
      const message = error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'message')?.value : undefined;
      const match = typeof message === 'string' ? /^HTTP ([1-5][0-9]{2}):/.exec(message) : null;
      if (match) statusCode = Number(match[1]);
    } catch { /* opaque error */ }
    lifecycleEvent(logger, LogLevel.WARN, 'webhook.http.failed', 'deliverWebhook', 'Webhook HTTP attempt rejected', { ...details, statusCode, elapsedMs: performance.now()-start, status: 'failed', reasonCode: statusCode ? 'HTTP_RESPONSE_REJECTED' : networkFailureCode(error) });
    throw error;
  }
}
