import { performance } from 'node:perf_hooks';
import { LogLevel, type LogContext, type LoggerService } from '../logger.service';

export type LifecycleLogger = Pick<LoggerService, 'event'>;

/** Observational only: even a broken transport/test double must not affect business state. */
export function lifecycleEvent(logger: LifecycleLogger, level: LogLevel, eventType: string,
  operation: string, message: string, details: LogContext = {}): void {
  try { logger.event?.(level, eventType, operation, message, details); } catch { /* logging is best effort */ }
}

/** Observe settlement without wrapping/adopting the caller's original promise. */
export function observeLifecycle<T>(logger: LifecycleLogger, prefix: string, operation: string,
  execute: () => Promise<T>, details: LogContext = {}): Promise<T> {
  const started = performance.now();
  const emit = (ok: boolean): void => lifecycleEvent(logger, ok ? LogLevel.INFO : LogLevel.WARN,
    `${prefix}.${ok ? 'completed' : 'failed'}`, operation,
    ok ? 'Lifecycle command completed' : 'Lifecycle command rejected', {
      ...details, status: ok ? 'succeeded' : 'failed', elapsedMs: Math.max(0, performance.now() - started),
      ...(!ok ? { reasonCode: 'COMMAND_REJECTED' } : {}),
    });
  try {
    const pending = execute();
    void pending.then(() => emit(true), () => emit(false));
    return pending;
  } catch (error) {
    emit(false);
    throw error;
  }
}

/** Only report a supported scheme, never a URL, host, username or password. */
export function proxyScheme(value: string): string {
  try {
    const protocol = new URL(value).protocol;
    return ['http:', 'https:', 'socks4:', 'socks5:'].includes(protocol) ? protocol.slice(0, -1) : 'unsupported';
  } catch { return 'invalid'; }
}

/** A reported Chromium proxy error is evidence of its classification, not proof of root cause. */
export function reportedProxyFailure(error: unknown): string | undefined {
  try {
    const code = typeof error === 'object' && error !== null ? Object.getOwnPropertyDescriptor(error, 'code')?.value : undefined;
    const message = typeof error === 'string' ? error : typeof error === 'object' && error !== null
      ? Object.getOwnPropertyDescriptor(error, 'message')?.value : undefined;
    const known = ['ERR_PROXY_CONNECTION_FAILED', 'ERR_TUNNEL_CONNECTION_FAILED', 'ERR_NO_SUPPORTED_PROXIES', 'ERR_PROXY_AUTH_REQUESTED', 'ERR_PROXY_AUTH_UNSUPPORTED'];
    if (typeof code === 'string' && known.includes(code)) return code;
    if (typeof message === 'string' && message.length <= 16384) {
      const match = /\bnet::(ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|ERR_NO_SUPPORTED_PROXIES|ERR_PROXY_AUTH_REQUESTED|ERR_PROXY_AUTH_UNSUPPORTED)\b/.exec(message);
      return match?.[1];
    }
  } catch { /* untrusted object */ }
  return undefined;
}
