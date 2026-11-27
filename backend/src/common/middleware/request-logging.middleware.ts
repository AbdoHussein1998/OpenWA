import type { Request, Response, NextFunction } from 'express';
import { performance } from 'node:perf_hooks';
import { createLogger, LogLevel } from '../services/logger.service';
import { lifecycleEvent } from '../services/logging/log-lifecycle';
import { bindRequestLogCallback } from '../services/request-context';

const logger = createLogger('HttpAccess');
const methods = new Set(['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS','CONNECT','TRACE']);

/** Only Express's registered route template, never originalUrl, baseUrl, query or body. */
export function requestLoggingMiddleware(req: Request, res: Response, next: NextFunction): void {
  const start = performance.now();
  let recorded = false;
  const record = bindRequestLogCallback((aborted: boolean) => {
    if (recorded) return;
    recorded = true;
    const path: unknown = req.route?.path;
    const route = typeof path === 'string' && /^\/[A-Za-z0-9_/:.*+()?-]{0,199}$/.test(path) ? path : '(unmatched)';
    const method = methods.has(req.method) ? req.method : 'UNKNOWN';
    const statusCode = res.headersSent || !aborted ? res.statusCode : undefined;
    const failed = aborted || (statusCode ?? 0) >= 400;
    const quiet = !failed && /^(\/api)?\/(health|metrics)(\/|$)/.test(route);
    lifecycleEvent(logger, (statusCode ?? 0) >= 500 ? LogLevel.ERROR : failed ? LogLevel.WARN : quiet ? LogLevel.DEBUG : LogLevel.INFO,
      aborted ? 'http.request.aborted' : 'http.request.completed', 'httpRequest',
      aborted ? 'HTTP response closed before completion' : 'HTTP response finished', {
        method, route, statusCode, elapsedMs: Math.max(0, performance.now() - start),
        status: failed ? 'failed' : 'succeeded', ...(aborted ? { reasonCode: 'RESPONSE_ABORTED' } : {}),
      });
  });
  const finish = () => { res.removeListener('close', close); record(false); };
  const close = () => { res.removeListener('finish', finish); record(!res.writableFinished); };
  res.once('finish', finish);
  res.once('close', close);
  next();
}
