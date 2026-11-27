import { EventEmitter, once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Request, Response } from 'express';
import { BROWSER_PLUGIN_UPLOAD_PATH, browserUploadRequestLimit, createBrowserUploadAdmission,
  isBrowserPluginUpload, wasBrowserUploadAdmitted } from './browser-upload-admission';
import { createInflightBodyBudget } from './inflight-body-budget';

const MiB = 1024 * 1024;
function request(headers: Record<string, string | undefined> = {}, method = 'POST', originalUrl = BROWSER_PLUGIN_UPLOAD_PATH) {
  return Object.assign(new EventEmitter(), {
    method, originalUrl, complete: false,
    headers: { 'content-type': 'multipart/form-data; boundary=----BrowserBoundary123', 'content-length': String(100 * MiB), ...headers },
    socket: { bytesRead: 0, remoteAddress: '127.0.0.1' }, destroy: jest.fn(),
  });
}
function response() {
  const headers: Record<string, string> = {};
  const result = { code: 0, payload: undefined as unknown };
  const res = Object.assign(new EventEmitter(), {
    headersSent: false, writableEnded: false,
    status(code: number) { result.code = code; return res; },
    set(name: string, value: string) { headers[name.toLowerCase()] = value; return res; },
    json(payload: unknown) { result.payload = payload; return res; },
  });
  return { res, headers, result };
}
function setup(overrides: Partial<Parameters<typeof createBrowserUploadAdmission>[0]> = {}) {
  const policy = createBrowserUploadAdmission({ maxZipBytes: 1536 * MiB, slots: 2,
    requestTimeoutMs: 300_000, platformSupported: true, ...overrides });
  const ordinary = createInflightBodyBudget(100 * MiB);
  function send(req = request()) {
    const { res, headers, result } = response();
    const next = jest.fn();
    const r = req as unknown as Request;
    const handler = isBrowserPluginUpload(r) ? policy.middleware : ordinary.middleware;
    handler(r, res as unknown as Response, next);
    return { req, res, headers, result, next, admitted: () => wasBrowserUploadAdmitted(r) };
  }
  return { policy, ordinary, send };
}

describe('Browser plugin streaming request admission', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('admits a 100 MiB upload without reserving its length as heap or consuming its stream', () => {
    const { send, policy, ordinary } = setup();
    const upload = send();
    expect(upload.next).toHaveBeenCalledTimes(1);
    expect(upload.admitted()).toBe(true);
    expect(upload.req.listenerCount('data')).toBe(0);
    expect(ordinary.currentBytes()).toBe(0);
    expect(policy.activeRequests()).toBe(1);
    upload.res.emit('finish');
    expect(policy.activeRequests()).toBe(0);
    expect(upload.admitted()).toBe(false);
  });

  it.each(['GET', 'PUT', 'PATCH'])('keeps %s on the ordinary budget', method => {
    const { send, policy } = setup();
    const response = send(request({}, method));
    expect(response.result.code).toBe(503);
    expect(policy.activeRequests()).toBe(0);
  });

  it.each(['/api/infra/browsers/plugins/install/catalog', '/api/infra/browsers/plugins/install/',
    '/api/infra/browsers/plugins/INSTALL', '/api/infra/browsers/plugins/%69nstall', '/api/messages/send'])
    ('does not exempt similar or ordinary paths: %s', url => {
      const { send } = setup();
      const response = send(request({}, 'POST', url));
      expect(response.result.code).toBe(503);
      expect(response.admitted()).toBe(false);
    });

  it('matches the exact path with a query string without bypassing the slot cap', () => {
    const { send, policy } = setup({ slots: 1 });
    const one = send(request({}, 'POST', BROWSER_PLUGIN_UPLOAD_PATH + '?x=1'));
    expect(one.admitted()).toBe(true);
    const two = send();
    expect(two.result).toMatchObject({ code: 503, payload: { code: 'UPLOAD_ADMISSION_FULL' } });
    expect(two.headers['retry-after']).toBe('1');
    expect(two.req.listenerCount('data')).toBe(0);
    one.res.emit('finish');
    expect(policy.activeRequests()).toBe(0);
    const retry = send();
    expect(retry.admitted()).toBe(true);
    retry.res.emit('finish');
  });

  it('keeps ordinary API requests independently protected during a browser upload', () => {
    const { send, ordinary } = setup();
    const large = send();
    const small = send(request({ 'content-length': String(20 * MiB), 'content-type': 'application/json' }, 'POST', '/api/messages/send'));
    expect(small.next).toHaveBeenCalledTimes(1);
    expect(ordinary.currentBytes()).toBe(20 * MiB);
    expect(send(request({ 'content-length': String(40 * MiB) }, 'POST', '/api/messages/send')).result.code).toBe(503);
    small.res.emit('finish'); large.res.emit('finish');
    expect(ordinary.currentBytes()).toBe(0);
  });

  it.each([
    [{ 'content-encoding': 'gzip' }, 415, 'UPLOAD_ENCODING_UNSUPPORTED'],
    [{ 'content-type': 'application/json' }, 415, 'UPLOAD_MULTIPART_REQUIRED'],
    [{ 'content-type': 'multipart/form-data' }, 415, 'UPLOAD_MULTIPART_REQUIRED'],
    [{ 'content-length': undefined, 'transfer-encoding': 'chunked' }, 411, 'UPLOAD_CONTENT_LENGTH_REQUIRED'],
    [{ 'content-length': undefined }, 411, 'UPLOAD_CONTENT_LENGTH_REQUIRED'],
    [{ 'content-length': '0' }, 400, 'UPLOAD_CONTENT_LENGTH_INVALID'],
    [{ 'content-length': '1e8' }, 400, 'UPLOAD_CONTENT_LENGTH_INVALID'],
    [{ 'content-length': '9007199254740993' }, 400, 'UPLOAD_CONTENT_LENGTH_INVALID'],
    [{ 'content-length': String(browserUploadRequestLimit(1536 * MiB) + 1) }, 413, 'UPLOAD_REQUEST_TOO_LARGE'],
  ] as const)('rejects invalid or over-limit streaming requests (%j)', (headers, status, code) => {
    const { send, policy } = setup();
    const result = send(request(headers));
    expect(result.result).toMatchObject({ code: status, payload: { code } });
    expect(result.next).not.toHaveBeenCalled();
    expect(policy.activeRequests()).toBe(0);
  });

  it('accepts a quoted boundary and exact maximum wire length', () => {
    const { send } = setup();
    const result = send(request({ 'content-type': 'multipart/form-data; boundary="a b"',
      'content-length': String(browserUploadRequestLimit(1536 * MiB)) }));
    expect(result.admitted()).toBe(true);
    result.res.emit('finish');
  });

  it('retains the Windows certification restriction', () => {
    const { send } = setup({ platformSupported: false });
    const response = send();
    expect(response.result).toMatchObject({ code: 503, payload: { code: 'UPLOAD_SPOOL_WINDOWS_ACL_NOT_CERTIFIED' } });
    expect(response.admitted()).toBe(false);
  });

  it('holds the admission slot until response after normal request close', () => {
    const { send, policy } = setup();
    const r = send();
    r.req.complete = true;
    r.req.emit('end'); r.req.emit('close');
    jest.advanceTimersByTime(400_000);
    expect(r.admitted()).toBe(true);
    expect(policy.activeRequests()).toBe(1);
    expect(r.req.destroy).not.toHaveBeenCalled();
    r.res.emit('finish'); r.res.emit('close');
    expect(policy.activeRequests()).toBe(0);
  });

  it('releases exactly once on disconnect and on an early unauthorized response', () => {
    const { send, policy } = setup();
    const aborted = send(); const other = send();
    aborted.req.emit('aborted'); aborted.req.emit('close'); aborted.res.emit('close');
    expect(policy.activeRequests()).toBe(1);
    other.res.emit('finish'); other.res.emit('close');
    expect(policy.activeRequests()).toBe(0);
  });

  it('expires a stalled sender, but not a progressing sender before the hard timeout', () => {
    const { send, policy } = setup({ requestTimeoutMs: 40_000 });
    const stalled = send(); const moving = send();
    for (let i = 0; i < 3; i++) { moving.req.socket.bytesRead += 1024; jest.advanceTimersByTime(5000); }
    expect(stalled.req.destroy).toHaveBeenCalledTimes(1);
    expect(moving.req.destroy).not.toHaveBeenCalled();
    expect(policy.activeRequests()).toBe(1);
    for (let i = 0; i < 5; i++) { moving.req.socket.bytesRead += 1024; jest.advanceTimersByTime(5000); }
    expect(moving.req.destroy).toHaveBeenCalledTimes(1);
    expect(policy.activeRequests()).toBe(0);
  });

  it('rejects invalid admission configuration at startup', () => {
    expect(() => setup({ slots: 0 })).toThrow();
    expect(() => setup({ requestTimeoutMs: 0 })).toThrow();
    expect(() => setup({ maxZipBytes: 0 })).toThrow();
  });
});

// Real Node HTTP transport, with the downstream consumer standing in for Nest/Multer.
// This proves byte delivery and admission, not authentication, ZIP validity or disk spooling.
it('streams a 100 MiB multipart request through the dedicated policy without charging the ordinary budget', async () => {
  const policy = createBrowserUploadAdmission({ maxZipBytes: 1536 * MiB, slots: 2,
    requestTimeoutMs: 300_000, platformSupported: true });
  const budget = createInflightBodyBudget(100 * MiB);
  let consumed = 0;
  const server = createServer((incoming, outgoing) => {
    const req = Object.assign(incoming, { originalUrl: incoming.url ?? '' }) as unknown as Request;
    const res = Object.assign(outgoing, {
      status(code: number) { outgoing.statusCode = code; return res; },
      set(name: string, value: string) { outgoing.setHeader(name, value); return res; },
      json(value: unknown) { outgoing.end(JSON.stringify(value)); return res; },
    }) as unknown as Response;
    (isBrowserPluginUpload(req) ? policy.middleware : budget.middleware)(req, res, () => {
      incoming.on('data', (chunk: Buffer) => { consumed += chunk.length; });
      incoming.on('end', () => outgoing.end(String(consumed)));
    });
  });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const header = Buffer.from('--abc\r\nContent-Disposition: form-data; name="file"; filename="sample.zip"\r\nContent-Type: application/zip\r\n\r\n');
    const tail = Buffer.from('\r\n--abc--\r\n');
    const size = 100 * MiB + header.length + tail.length;
    const result = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
      const upload = httpRequest({ hostname: '127.0.0.1', port: (server.address() as AddressInfo).port,
        path: BROWSER_PLUGIN_UPLOAD_PATH, method: 'POST', headers: {
          'content-length': size, 'content-type': 'multipart/form-data; boundary=abc',
        } }, response => {
        let body = ''; response.on('data', chunk => { body += chunk.toString(); });
        response.on('end', () => resolve({ status: response.statusCode, body }));
        response.on('error', reject);
      });
      upload.on('error', reject);
      void (async () => {
        try {
          if (!upload.write(header)) await once(upload, 'drain');
          const chunk = Buffer.alloc(MiB, 0x61);
          for (let i = 0; i < 100; i++) if (!upload.write(chunk)) await once(upload, 'drain');
          upload.end(tail);
        } catch (error) { upload.destroy(); reject(error); }
      })();
    });
    expect(result).toEqual({ status: 200, body: String(size) });
    expect(consumed).toBe(size);
    expect(budget.currentBytes()).toBe(0);
    expect(policy.activeRequests()).toBe(0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 20_000);
