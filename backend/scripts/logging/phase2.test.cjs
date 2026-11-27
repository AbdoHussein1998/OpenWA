// Standalone smoke tests for source-only distributions. This is not a Nest integration suite.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logging-phase2-'));
process.env.LOG_ARCHIVE_DIR = dir;
delete process.env.LOG_STORAGE_LEVEL;
const originalLoad = Module._load;
const originalTs = require.extensions['.ts'];
let modules;
try {
  // Only the Nest decorator is stubbed. All logger, sanitizer, ALS and writer code is real.
  Module._load = function (name, ...rest) {
    return name === '@nestjs/common' ? { Injectable: () => target => target, Scope: { TRANSIENT: 1 } } : originalLoad.call(this, name, ...rest);
  };
  require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, experimentalDecorators: true }, fileName: filename,
  }).outputText, filename);
  const base = '../../src/common/services/';
  modules = { ...require(base + 'logger.service.ts'), ...require(base + 'request-context.ts'),
    ...require(base + 'logging/log-sanitizer.ts'), ...require(base + 'logging/logging-settings.ts'),
    ...require(base + 'logging/log-entry.interface.ts'), ...require(base + 'logging/log-entry-budget.ts'),
    ...require(base + 'logging/log-writer.ts') };
} finally {
  Module._load = originalLoad;
  if (originalTs) require.extensions['.ts'] = originalTs;
  else delete require.extensions['.ts'];
}
const { createLogger, LoggerService, LogLevel, LogFormat, applicationLogWriter, runWithRequestId, setRequestActor,
  safeLogError, sanitizeLogMetadata, sanitizeLogText, getStorageLevel, getStackMaxBytes, getErrorCauseMaxDepth, getMetadataMaxDepth, isLevelEnabled, MAX_LOG_ENTRY_BYTES } = modules;
function capture(fn) {
  const entries = [], output = [];
  const methods = ['log', 'warn', 'error'];
  const saved = methods.map(m => console[m]);
  const write = applicationLogWriter.write;
  const old = process.env.LOG_STORAGE_LEVEL;
  const level = LoggerService.getLogLevel();
  LoggerService.setLogFormat(LogFormat.JSON);
  LoggerService.setLogLevel(LogLevel.TRACE);
  applicationLogWriter.write = e => entries.push(e);
  methods.forEach(m => console[m] = s => output.push(JSON.parse(s)));
  return Promise.resolve().then(() => fn(entries, output)).finally(() => {
    applicationLogWriter.write = write;
    methods.forEach((m, i) => console[m] = saved[i]);
    LoggerService.setLogLevel(level);
    LoggerService.setLogFormat(null);
    if (old === undefined) delete process.env.LOG_STORAGE_LEVEL; else process.env.LOG_STORAGE_LEVEL = old;
  });
}
test('canonical fields protected and legacy fields retained', () => capture((entries, output) => {
  runWithRequestId('req-real', () => {
    setRequestActor({ apiKeyId: 'actor-real' });
    createLogger('Smoke').event(LogLevel.INFO, 'session.start', 'start', 'test', { schemaVersion: 1, sequenceNumber: -1, processId: 0,
      component: 'fake', requestId: 'fake', eventId: 'fake', actorId: 'fake', status: 'bogus', elapsedMs: -1, action: 'probe',
      sessionId: 's-1', password: 'SECRET-1', metadata: { action: 'fake' } });
  });
  const e = entries[0];
  assert.equal(e.schemaVersion, 2); assert.equal(e.processId, process.pid); assert.equal(e.component, 'Smoke');
  assert.equal(e.requestId, 'req-real'); assert.equal(e.actorId, 'actor-real'); assert.notEqual(e.eventId, 'fake');
  assert.equal(e.status, undefined); assert.equal(e.elapsedMs, undefined); assert.equal(e.sessionId, 's-1');
  assert.equal(e.action, 'probe'); assert.equal(e.metadata.action, 'probe'); assert.equal(e.password, '[REDACTED]');
  assert.deepEqual(output[0], JSON.parse(JSON.stringify(e)));
  createLogger('Other').log('second'); assert.ok(entries[1].sequenceNumber > e.sequenceNumber);
  assert.equal(entries[1].eventType, 'application.log');
}));
test('console and storage thresholds are independent', () => capture((entries, output) => {
  process.env.LOG_STORAGE_LEVEL = 'info';
  const logger = createLogger('Smoke'); logger.debug('console'); logger.log('both');
  assert.deepEqual(entries.map(e => e.level), ['info']); assert.equal(output.length, 2);
  LoggerService.setLogLevel(LogLevel.INFO); process.env.LOG_STORAGE_LEVEL = 'trace'; logger.trace('storage');
  assert.equal(output.length, 2); assert.deepEqual(entries.map(e => e.level), ['info', 'trace']);
  assert.equal(getStorageLevel({LOG_STORAGE_LEVEL:'error'}), 'trace'); assert.equal(isLevelEnabled('bogus', 'trace'), false);
}));
test('nested errors, redaction, arrays, accessors and legacy trace', () => capture((entries, output) => {
  const cause = Object.assign(new TypeError('token=INNER_SECRET'), { code: 'E_INNER' });
  const err = Object.assign(new Error('password="OUTER SECRET"'), { cause });
  err.stack = 'Error: password="OUTER SECRET"\n' + '    at frame (index.ts:1:1)\n'.repeat(200);
  const logger = createLogger('Smoke');
  logger.log('failed', { error: err, unknown: ['ARRAY_SECRET'], providerId: 'chromium', browserVersion: '131.0.1', signal: 'SIGTERM',
    get poisoned() { throw Error('not executed'); } });
  assert.ok(entries[0].error.stack.length > 1024); assert.equal(entries[0].error.cause.name, 'TypeError');
  assert.equal(entries[0].error.cause.code, 'E_INNER'); assert.equal(entries[0].browserVersion, '131.0.1');
  assert.equal(entries[0].providerId, 'chromium'); assert.equal(entries[0].signal, 'SIGTERM');
  assert.doesNotMatch(JSON.stringify(entries[0]), /INNER_SECRET|OUTER SECRET|ARRAY_SECRET/);
  assert.deepEqual(output[0], JSON.parse(JSON.stringify(entries[0])));
  logger.error('legacy', 'stack trace'); assert.equal(entries[1].trace, 'stack trace'); assert.equal(entries[1].error.stack, 'stack trace');
}));
test('oversize bounded before fanout and retains error', () => capture((entries, output) => {
  const err = new Error('failure'); err.stack = '\\'.repeat(16000);
  createLogger('Smoke').log('large', { error: err, data: Array.from({length:24}, () => ({reason:'x'.repeat(1000)})) });
  assert.ok(Buffer.byteLength(JSON.stringify(entries[0])) + 1 <= MAX_LOG_ENTRY_BYTES);
  assert.equal(entries[0].metadata.truncated, true); assert.equal(entries[0].error.name, 'Error');
  assert.deepEqual(output[0], JSON.parse(JSON.stringify(entries[0])));
}));
test('cyclic error and context, original rejection preserved', () => capture(async entries => {
  const err = new Error('fail'); err.cause = err;
  assert.equal(safeLogError(err).cause.name, 'CircularCause');
  const cyclic = {}; cyclic.self = cyclic; assert.equal(sanitizeLogMetadata({cyclic}).cyclic.self, '[CIRCULAR]');
  await assert.rejects(createLogger('Smoke').withOperation('test', async () => { throw err; }), e => e === err);
  assert.equal(entries[1].error.cause.name, 'CircularCause');
}));
test('credential patterns, prototype keys and validated settings', () => {
  const text = sanitizeLogText('"apiKey":"QUOTED SECRET" ws://localhost:9222/devtools/browser/CDP_SECRET https://user:URL_SECRET@example.test/?q=QUERY_SECRET');
  assert.doesNotMatch(text, /QUOTED SECRET|CDP_SECRET|URL_SECRET|QUERY_SECRET/);
  const data = sanitizeLogMetadata(JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"providerId":"valid-provider"}'));
  assert.equal(Object.hasOwn(data, '__proto__'), false); assert.equal(Object.hasOwn(data, 'constructor'), false);
  assert.equal({}.polluted, undefined); assert.equal(data.providerId, 'valid-provider');
  assert.equal(getStackMaxBytes({LOG_STACK_MAX_BYTES:'4096'}), 4096);
  assert.equal(getStackMaxBytes({LOG_STACK_MAX_BYTES:'9999999'}), 16384);
  assert.equal(getErrorCauseMaxDepth({LOG_ERROR_CAUSE_MAX_DEPTH:'0'}), 0);
  assert.equal(getMetadataMaxDepth({LOG_METADATA_MAX_DEPTH:'9'}), 5);
  assert.ok(Buffer.byteLength(sanitizeLogText('ع'.repeat(1000))) <= 1024);
});
test('actual writer persists bounded V2 JSON and flushes', async () => {
  LoggerService.setLogLevel(LogLevel.FATAL);
  const logger = createLogger('Smoke');
  logger.log('disk event', { sessionId: 's1', error: new Error('token=DISK_SECRET') });
  await applicationLogWriter.flush();
  const file = fs.readdirSync(dir).find(f => f.endsWith('.ndjson'));
  assert.ok(file); const text = fs.readFileSync(path.join(dir, file), 'utf8');
  const e = JSON.parse(text); assert.equal(e.schemaVersion, 2); assert.equal(e.sessionId, 's1');
  assert.ok(e.error.stack); assert.doesNotMatch(text, /DISK_SECRET/);
  assert.ok(Buffer.byteLength(text) <= MAX_LOG_ENTRY_BYTES);
});
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
