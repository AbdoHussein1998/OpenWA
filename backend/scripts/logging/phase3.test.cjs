// Standalone smoke tests for source-only distributions. This is not a Nest integration suite.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logging-phase3-'));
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
    ...require(base + 'logging/log-writer.ts'), ...require(base + 'logging/log-context.ts'), ...require('../../src/engine/adapters/baileys-logger.ts') };
} finally {
  Module._load = originalLoad;
  if (originalTs) require.extensions['.ts'] = originalTs;
  else delete require.extensions['.ts'];
}
const { createLogger, LoggerService, LogLevel, LogFormat, applicationLogWriter, runWithRequestId, setRequestActor,
  runWithLogRoot, runWithLogOperation, getOperationalLogContext, bindOperationalCallback, captureQueuedLogContext,
  runWithJobLogContext, createBaileysLogger } = modules;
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
test('request roots isolate concurrent session workflows even with repeated client request IDs', () => capture(async entries => {
  const log = createLogger('Phase3');
  await Promise.all(['s1', 's2'].map(sessionId => runWithRequestId('same-client-id', () => {
    setRequestActor({ apiKeyId: `key-${sessionId}` });
    return runWithLogOperation({ sessionId }, async () => {
      log.log('before'); await new Promise(resolve => setImmediate(resolve));
      log.log('after', { sessionId: 'legacy-name', correlationId: 'spoof' });
    });
  })));
  for (const id of ['s1', 's2']) {
    const group = entries.filter(e => e.sessionId === id);
    assert.equal(group.length, 2); assert.equal(group[0].correlationId, group[1].correlationId);
    assert.equal(group[0].operationId, group[1].operationId);
    assert.equal(group[1].actorId, `key-${id}`); assert.notEqual(group[1].correlationId, 'spoof');
  }
  assert.notEqual(entries.find(e=>e.sessionId==='s1').correlationId,entries.find(e=>e.sessionId==='s2').correlationId);
  assert.equal(getOperationalLogContext(), undefined);
}));
test('nested operation events share correlation, carry distinct parent/child IDs and preserve outcomes', () => capture(async entries => {
  const log = createLogger('Phase3'), error = new Error('original');
  const result = await log.withOperation('outer', async () => {
    log.log('outer-body');
    await assert.rejects(log.withOperation('inner', async () => { log.log('inner-body'); throw error; }), e => e === error);
    log.log('outer-resumed'); return 42;
  }, { sessionId: 's1' });
  assert.equal(result, 42); assert.equal(new Set(entries.map(e=>e.correlationId)).size, 1);
  const outer = entries.find(e=>e.message==='outer-body'), inner = entries.find(e=>e.message==='inner-body');
  assert.notEqual(outer.operationId,inner.operationId); assert.equal(inner.parentOperationId,outer.operationId);
  assert.equal(entries.find(e=>e.eventType==='operation.failed').operationId,inner.operationId);
  assert.equal(entries.find(e=>e.message==='outer-resumed').operationId,outer.operationId);
}));
test('bound stale callback preserves original browser/engine and promise identity, not invoking actor', () => capture(async entries => {
  const log=createLogger('Phase3'); let callback;
  const original=Promise.resolve(123);
  runWithRequestId('original-request', () => runWithLogOperation({ sessionId:'s1', engineGenerationId:'e1', connectionAttemptId:'a1',browserInstanceId:'b1' }, () => {
    callback=bindOperationalCallback(function(arg){assert.equal(this.marker, 7); assert.equal(arg,'arg'); log.log('stale'); return original;});
  }));
  runWithRequestId('unrelated-request', () => { setRequestActor({apiKeyId:'unrelated-key'});
    runWithLogOperation({sessionId:'s2',engineGenerationId:'e2',browserInstanceId:'b2'},()=>{
      assert.equal(callback.call({marker:7},'arg'),original); log.log('current');
    });
  });
  assert.deepEqual([entries[0].sessionId,entries[0].engineGenerationId,entries[0].browserInstanceId],['s1','e1','b1']);
  assert.equal(entries[0].requestId,undefined); assert.equal(entries[0].actorId,undefined);
  assert.equal(entries[1].actorId,'unrelated-key'); assert.equal(entries[1].sessionId,'s2');
}));
test('engine callback uses precise browser scope only for matching generation; replacement clears retired IDs', () => capture(entries=>{
  const log=createLogger('Phase3');
  runWithLogOperation({sessionId:'s',engineGenerationId:'e1',connectionAttemptId:'a1'},()=>{
    const cb=bindOperationalCallback(()=>log.log('engine callback'),{},false,true);
    runWithLogOperation({browserInstanceId:'b1'},()=>cb());
    runWithLogOperation({engineGenerationId:'e2',connectionAttemptId:'a2'},()=>{
      log.log('new'); cb();
    });
  });
  assert.equal(entries[0].browserInstanceId,'b1'); assert.equal(entries[1].browserInstanceId,undefined);
  assert.equal(entries[1].engineGenerationId,'e2'); assert.equal(entries[2].engineGenerationId,'e1');
  assert.equal(entries[2].browserInstanceId,undefined);
}));
test('queued carrier is allowlisted, retries share correlation, legacy retries stable and namespaced', () => capture(entries=>{
  const log=createLogger('Phase3'); let carrier, parent;
  runWithRequestId('req-1',()=>{setRequestActor({apiKeyId:'key-1'});runWithLogOperation({sessionId:'s1',engineGenerationId:'e1'},()=>{
    parent=getOperationalLogContext(); carrier=JSON.parse(JSON.stringify(captureQueuedLogContext()));
  });});
  assert.deepEqual(Object.keys(carrier).sort(),['correlationId','parentOperationId']);
  for(let i=0;i<2;i++) runWithJobLogContext('webhook','job-1','s1',{...carrier,actorId:'forged',sessionId:'wrong',engineGenerationId:'wrong'},()=>log.log('job'));
  for(const queue of ['ingress','ingress','webhook']) runWithJobLogContext(queue,'old-job','s2',{correlationId:'bad\nvalue'},()=>log.log('legacy'));
  assert.equal(entries[0].correlationId,parent.correlationId); assert.equal(entries[0].parentOperationId,parent.operationId);
  assert.equal(entries[0].sessionId,'s1'); assert.equal(entries[0].jobId,'job-1'); assert.equal(entries[0].actorId,undefined);
  assert.equal(entries[0].engineGenerationId,undefined); assert.equal(entries[0].correlationId,entries[1].correlationId);
  assert.notEqual(entries[0].operationId,entries[1].operationId); assert.equal(entries[2].correlationId,entries[3].correlationId);
  assert.notEqual(entries[3].correlationId,entries[4].correlationId);
}));
test('independent domain callbacks start fresh workflows and scoped context never leaks to caller', () => capture(entries=>{
  const log=createLogger('Phase3');let cb;
  runWithLogRoot({sessionId:'s1',engineGenerationId:'e1'},()=>{cb=bindOperationalCallback(()=>log.log('message'),{},true);});
  cb();cb();log.log('outside');
  assert.notEqual(entries[0].correlationId,entries[1].correlationId);assert.equal(entries[0].sessionId,'s1');
  assert.equal(entries[1].engineGenerationId,'e1');assert.equal(entries[2].correlationId,undefined);
}));
test('Baileys wire logger retains registered session and never serializes protocol content', () => capture(entries=>{
  const previous=process.env.BAILEYS_LOG_LEVEL;process.env.BAILEYS_LOG_LEVEL='warn';
  try{
    const native=runWithLogRoot({sessionId:'db-s1',engineGenerationId:'e1'},()=>createBaileysLogger({sessionId:'db-s1'}));
    runWithLogRoot({sessionId:'db-s2',engineGenerationId:'e2'},()=>native.warn({secret:'WIRE_SECRET'},'timeout WIRE_SECRET'));
    assert.equal(entries[0].sessionId,'db-s1');assert.equal(entries[0].engineGenerationId,'e1');
    assert.equal(entries[0].reasonCode,'TIMEOUT');assert.doesNotMatch(JSON.stringify(entries[0]),/WIRE_SECRET/);
  }finally{if(previous===undefined)delete process.env.BAILEYS_LOG_LEVEL;else process.env.BAILEYS_LOG_LEVEL=previous;}
}));
test.after(async()=>{await applicationLogWriter.flush();fs.rmSync(dir,{recursive:true,force:true});});
