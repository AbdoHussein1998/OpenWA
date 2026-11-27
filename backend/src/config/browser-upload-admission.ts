import type { Request, Response, NextFunction } from 'express';

/** Only this literal API route can use the disk-streaming admission policy. */
export const BROWSER_PLUGIN_UPLOAD_PATH = '/api/infra/browsers/plugins/install';
/** Wire bytes include multipart headers, filename and boundary, not just ZIP bytes. */
export const BROWSER_UPLOAD_MULTIPART_OVERHEAD_BYTES = 64 * 1024;
const STALL_TIMEOUT_MS = 15_000;
const STALL_POLL_MS = 5_000;
const admitted = new WeakSet<Request>();

export function browserUploadRequestLimit(maxZipBytes: number): number {
  return maxZipBytes + BROWSER_UPLOAD_MULTIPART_OVERHEAD_BYTES;
}

export function isBrowserPluginUpload(req: Request): boolean {
  return req.method === 'POST' && req.originalUrl.split('?', 1)[0] === BROWSER_PLUGIN_UPLOAD_PATH;
}

/** Checked by the route guard so aliases or a missing middleware cannot bypass admission. */
export function wasBrowserUploadAdmitted(req: Request): boolean {
  return admitted.has(req);
}

export interface BrowserUploadAdmissionOptions {
  maxZipBytes: number;
  slots: number;
  requestTimeoutMs: number;
  platformSupported: boolean;
}

/**
 * Reserve a small, bounded number of streaming requests instead of charging the entire
 * declared archive as heap. Does not consume the body or grant authorization. The Nest
 * guards must authorize before Multer opens a file; the existing filesystem spool remains
 * the authoritative cross-worker disk admission. Ordinary routes keep the global budget.
 */
export function createBrowserUploadAdmission(options: BrowserUploadAdmissionOptions) {
  const { maxZipBytes, slots, requestTimeoutMs, platformSupported } = options;
  if (!Number.isSafeInteger(maxZipBytes) || maxZipBytes < 1024 ||
      !Number.isSafeInteger(browserUploadRequestLimit(maxZipBytes)) ||
      !Number.isSafeInteger(slots) || slots < 1 || slots > 4 ||
      !Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1 || requestTimeoutMs > 2_147_483_647) {
    throw new Error('Invalid browser upload admission configuration');
  }
  const maxRequestBytes = browserUploadRequestLimit(maxZipBytes);
  let active = 0;

  const middleware = (req: Request, res: Response, next: NextFunction): void => {
    const reject = (statusCode: number, code: string, message: string) => {
      if (res.headersSent || res.writableEnded) { req.destroy(); return; }
      if (statusCode === 503) res.set('Retry-After', '1');
      res.status(statusCode).set('Connection', 'close').json({ statusCode, code, message });
    };
    // Fail closed even if this middleware is accidentally mounted on another path.
    if (!isBrowserPluginUpload(req)) {
      reject(400, 'UPLOAD_ROUTE_INVALID', 'Use the canonical browser plugin upload endpoint');
      return;
    }
    const encoding = (req.headers['content-encoding'] ?? '').trim().toLowerCase();
    if (encoding !== '' && encoding !== 'identity') {
      reject(415, 'UPLOAD_ENCODING_UNSUPPORTED', 'Compressed HTTP request bodies are not supported');
      return;
    }
    // Deliberately accept only a single multipart boundary parameter (standard browser FormData).
    // A boundary is at most 70 characters; quoted boundaries may contain spaces, but not at the end.
    const contentType = req.headers['content-type'] ?? '';
    const match = /^multipart\/form-data[ \t]*;[ \t]*boundary=(?:"([A-Za-z0-9'()+_,.\/:=? -]{1,70})"|([A-Za-z0-9'+_.-]{1,70}))[ \t]*$/i.exec(contentType);
    const boundary = match?.[1] ?? match?.[2];
    if (!boundary || boundary.endsWith(' ')) {
      reject(415, 'UPLOAD_MULTIPART_REQUIRED', 'Use multipart/form-data with one file and a valid boundary');
      return;
    }
    // Do not admit unknown-length/chunked bodies into this exception to the global budget.
    // The whole multipart envelope must have a provable upper bound before the stream is read.
    const rawLength = req.headers['content-length'];
    if (req.headers['transfer-encoding'] !== undefined || rawLength === undefined) {
      reject(411, 'UPLOAD_CONTENT_LENGTH_REQUIRED', 'Browser plugin uploads require Content-Length');
      return;
    }
    const length = Number(rawLength);
    if (!/^[0-9]+$/.test(rawLength) || !Number.isSafeInteger(length) || length <= 0) {
      reject(400, 'UPLOAD_CONTENT_LENGTH_INVALID', 'Invalid upload Content-Length');
      return;
    }
    if (length > maxRequestBytes) {
      reject(413, 'UPLOAD_REQUEST_TOO_LARGE', 'Browser plugin upload exceeds the request size limit');
      return;
    }
    if (!platformSupported) {
      reject(503, 'UPLOAD_SPOOL_WINDOWS_ACL_NOT_CERTIFIED', 'Browser plugin upload is not certified on this host');
      return;
    }
    if (active >= slots) {
      reject(503, 'UPLOAD_ADMISSION_FULL', 'All browser plugin upload slots are busy; retry later');
      return;
    }

    // Closing the connection after this dedicated response also discards any unread body
    // if a guard rejects it. No 'data' listener is attached before the authorized consumer.
    res.set('Connection', 'close');
    active++;
    admitted.add(req);
    let released = false;
    let stallTimer: ReturnType<typeof setInterval> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const stopTimers = () => {
      if (stallTimer !== undefined) clearInterval(stallTimer);
      if (deadline !== undefined) clearTimeout(deadline);
      stallTimer = deadline = undefined;
    };
    const release = () => {
      if (released) return;
      released = true;
      stopTimers();
      admitted.delete(req);
      active--;
    };
    const abort = () => { release(); req.destroy(); };
    res.once('finish', release);
    res.once('close', () => { if (req.complete) release(); else abort(); });
    res.once('error', abort);
    req.once('aborted', release);
    req.once('error', abort);
    req.once('close', () => {
      // IncomingMessage.close also fires on NORMAL body completion. Keep the request slot
      // until the controller's response/cleanup, not just until the last byte arrives.
      if (!req.complete) release();
      else stopTimers();
    });
    req.once('end', stopTimers);

    if (!req.complete) {
      let lastBytes = req.socket.bytesRead;
      let lastProgress = Date.now();
      stallTimer = setInterval(() => {
        if (req.complete) { stopTimers(); return; }
        const current = req.socket.bytesRead;
        if (current !== lastBytes) { lastBytes = current; lastProgress = Date.now(); }
        else if (Date.now() - lastProgress >= STALL_TIMEOUT_MS) abort();
      }, STALL_POLL_MS);
      deadline = setTimeout(() => { if (req.complete) stopTimers(); else abort(); }, requestTimeoutMs);
      stallTimer.unref();
      deadline.unref();
    }
    next();
  };
  return { middleware, activeRequests: () => active, maxRequestBytes };
}
