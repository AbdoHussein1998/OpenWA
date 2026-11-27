// Standalone frontend transport tests. Uses the repository's TypeScript package, no DOM/React runtime.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const source = path.resolve(__dirname, '../../src');
const oldLoader = require.extensions['.ts'];
const oldFetch = globalThis.fetch;
let origin = '';
require.extensions['.ts'] = (module, filename) => {
  const text = fs.readFileSync(filename, 'utf8').replaceAll('import.meta.env', JSON.stringify({ VITE_API_URL: origin }));
  const js = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  module._compile(js, filename);
};
function storage() {
  const data = new Map();
  return { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k) };
}
const priorLocal = globalThis.localStorage, priorSession = globalThis.sessionStorage;
globalThis.localStorage = storage(); globalThis.sessionStorage = storage();
function load(base = '') {
  origin = base;
  for (const file of ['services/api.ts', 'services/operationalLogs.ts']) delete require.cache[path.join(source, file)];
  return { api: require(path.join(source, 'services/api.ts')), logs: require(path.join(source, 'services/operationalLogs.ts')) };
}
after(() => {
  globalThis.fetch = oldFetch;
  if (priorLocal === undefined) delete globalThis.localStorage; else globalThis.localStorage = priorLocal;
  if (priorSession === undefined) delete globalThis.sessionStorage; else globalThis.sessionStorage = priorSession;
  if (oldLoader) require.extensions['.ts'] = oldLoader; else delete require.extensions['.ts'];
});
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const controller = () => new AbortController();
const event = id => ({ eventId: id, timestamp: '2026-11-24T12:00:00Z', level: 'info' });

test('authenticated requests use the configured API base once, prefer session storage, and reject redirects', async () => {
  globalThis.localStorage.setItem('openwa_api_key', 'test-persistent-key');
  globalThis.sessionStorage.setItem('openwa_api_key', 'test-session-key');
  for (const base of ['', 'https://gateway.example.test/']) {
    const { api, logs } = load(base);
    const ac = controller();
    globalThis.fetch = async (url, init) => {
      assert.equal(url, `${base.replace(/\/$/, '')}/api/infra/logs/status`);
      assert.equal(init.headers.get('X-API-Key'), 'test-session-key');
      assert.equal(init.headers.get('Accept'), 'application/json');
      assert.equal(init.redirect, 'error');
      assert.equal(init.signal, ac.signal);
      assert.equal(init.cache, 'no-store');
      assert.ok(!url.includes('test-session-key'));
      return json({ droppedEvents: 0 });
    };
    assert.deepEqual(await logs.getLogJson(`${logs.LOGS}/status`, ac.signal), { droppedEvents: 0 });
    await assert.rejects(api.requestResponse('//external.example.test/path'), /relative API endpoint/);
  }
});

test('non-success responses reuse the established error status and revoked-key handling', async () => {
  const { api } = load();
  globalThis.fetch = async () => json({ message: 'Permission denied', code: 'FORBIDDEN' }, 403);
  await assert.rejects(api.requestResponse('/infra/logs/status'), err => err.status === 403 && err.code === 'FORBIDDEN');
  globalThis.fetch = async () => json({ message: 'Unauthorized' }, 401);
  await assert.rejects(api.requestResponse('/infra/logs/status'), err => err.status === 401);
  assert.equal(globalThis.sessionStorage.getItem('openwa_api_key'), null);
  assert.equal(globalThis.localStorage.getItem('openwa_api_key'), null);
});

test('search and cursor parameters are encoded without empty filters or duplicate prefixes', () => {
  const { logs } = load();
  const applied = logs.explorerQuery('error', 'sessionId', ' a+b:c ');
  assert.equal(logs.queryPath(logs.LOGS, { ...applied, cursor: 'cursor_1' }), '/infra/logs?range=24h&limit=50&level=error&sessionId=a%2Bb%3Ac&cursor=cursor_1');
  assert.equal(logs.queryPath(logs.LOGS, logs.explorerQuery('', 'sessionId', ' ')), '/infra/logs?range=24h&limit=50');
});

test('diagnostic create and cancel use the backend contract and the existing key header', async () => {
  const { logs } = load();
  globalThis.sessionStorage.setItem('openwa_api_key', 'test-key');
  const ac = controller(), seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push([url, init.method, init.body ? JSON.parse(init.body) : undefined]);
    assert.equal(init.headers.get('X-API-Key'), 'test-key');
    assert.equal(init.signal, ac.signal);
    if (init.method === 'POST') { assert.equal(init.headers.get('Content-Type'), 'application/json'); return json({ id: 'override-1' }); }
    return new Response(null, { status: 204 });
  };
  await logs.changeDiagnostic('POST', ac.signal, { scope: 'sessionId', value: 'session-a', durationMinutes: 15 });
  await logs.changeDiagnostic('DELETE', ac.signal, 'override-1');
  assert.deepEqual(seen, [
    ['/api/infra/logs/diagnostics', 'POST', { scope: 'sessionId', value: 'session-a', durationMinutes: 15 }],
    ['/api/infra/logs/diagnostics/override-1', 'DELETE', undefined],
  ]);
});

function sse(chunks, onCancel) {
  return new Response(new ReadableStream({ start(c) { for (const chunk of chunks) c.enqueue(chunk); c.close(); }, cancel: onCancel }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
}
test('SSE parser handles fragmented UTF-8, CRLF, terminal gaps and ignores subsequent frames', async () => {
  const { logs } = load(), ac = controller(), received = [];
  const input = new TextEncoder().encode('event: ready\r\ndata: {}\r\n\r\nevent: log\ndata: {"eventId":"a","message":"مرحبا"}\n\nevent: gap\ndata: {"reason":"index_cursor_gap"}\n\nevent: log\ndata: {"eventId":"b"}\n\n');
  const fragments = Array.from(input, byte => Uint8Array.of(byte));
  await logs.consumeLogStream(sse(fragments), ac.signal, frame => received.push(frame));
  assert.deepEqual(received.map(frame => frame.kind), ['ready', 'log', 'gap']);
  assert.equal(received[1].data.message, 'مرحبا');
});

test('SSE distinguishes unannounced disconnect from a normal end and rejects oversized frames', async () => {
  const { logs } = load(), enc = new TextEncoder();
  await assert.rejects(logs.consumeLogStream(sse([enc.encode('event: ready\ndata: {}\n\n')]), controller().signal, () => {}), /disconnected/);
  await logs.consumeLogStream(sse([enc.encode('event: end\ndata: {}\n\n')]), controller().signal, () => {});
  await assert.rejects(logs.consumeLogStream(sse([enc.encode('x'.repeat(512 * 1024 + 1))]), controller().signal, () => {}), /too large/);
});

test('aborting a waiting live stream cancels its reader and emits no late records', async () => {
  const { logs } = load(), ac = controller(); let cancelled = false;
  const response = new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { 'content-type': 'text/event-stream' } });
  const pending = logs.consumeLogStream(response, ac.signal, () => assert.fail('aborted stream emitted a record'));
  ac.abort(); await pending; assert.equal(cancelled, true);
});

test('live event buffer deduplicates by event ID and caps records at 200', () => {
  const { logs } = load();
  let records = [];
  for (let i = 0; i < 205; i++) records = logs.appendLiveEvent(records, event(`e-${i}`));
  assert.equal(records.length, 200); assert.equal(records[0].eventId, 'e-204');
  assert.equal(logs.appendLiveEvent(records, event('e-204')), records);
  assert.equal(logs.appendLiveEvent(records, { eventId: 'invalid' }), records);
});

test('archive download is bounded even without Content-Length and refuses unexpected content', async () => {
  const { logs } = load(), ac = controller();
  const response = () => new Response(new ReadableStream({ start(c) { c.enqueue(Uint8Array.of(1, 2)); c.enqueue(Uint8Array.of(3, 4)); c.close(); } }), { headers: { 'content-type': 'application/gzip' } });
  await assert.rejects(logs.boundedBlob(response(), ac.signal, 3, 'application/gzip'), /size limit/);
  const blob = await logs.boundedBlob(response(), ac.signal, 4, 'application/gzip');
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [1, 2, 3, 4]);
  await assert.rejects(logs.boundedBlob(json({ message: 'not a gzip file' }), ac.signal, 500, 'application/gzip'), /Unexpected download response/);
});

test('JSON reads reject an HTML proxy/login page rather than accepting it as log data', async () => {
  const { logs } = load();
  globalThis.fetch = async () => new Response('<html></html>', { headers: { 'content-type': 'text/html' } });
  await assert.rejects(logs.getLogJson(`${logs.LOGS}/status`, controller().signal), /Unexpected logging API response/);
});
