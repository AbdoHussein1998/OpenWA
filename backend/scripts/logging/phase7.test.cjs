const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const ts = require('typescript');
const os = require('node:os');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logging-phase7-'));
process.env.LOG_ARCHIVE_DIR = dir;
process.env.LOG_STORAGE_LEVEL = 'trace';
const originalLoad = Module._load;
const originalTs = require.extensions['.ts'];
const SessionStatus = { CREATED: 'created', READY: 'ready', DISCONNECTED: 'disconnected' };
let m;
try {
  Module._load = function (name, ...rest) {
    if (name === '@nestjs/common') return { Injectable: () => target => target, Scope: { TRANSIENT: 1 } };
    if (name === './entities/session.entity') return { SessionStatus };
    return originalLoad.call(this, name, ...rest);
  };
  require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, experimentalDecorators: true }, fileName: filename,
  }).outputText, filename);
  const base = '../../src/common/services/';
  m = { ...require(base+'logger.service.ts'), ...require(base+'logging/log-lifecycle.ts'), ...require(base+'logging/log-context.ts'),
    ...require(base+'logging/log-writer.ts'), ...require('../../src/modules/session/session-status-broadcaster.ts'),
    ...require('../../src/engine/browser/browser-process-supervisor.ts') };
} finally {
  Module._load = originalLoad;
  if (originalTs) require.extensions['.ts'] = originalTs; else delete require.extensions['.ts'];
}
const { LogLevel, LoggerService, createLogger, lifecycleEvent, observeLifecycle, proxyScheme, reportedProxyFailure, runWithLogRoot, runWithLogOperation,
  applicationLogWriter, SessionStatusBroadcaster, BrowserProcessSupervisor, bindOperationalCallback } = m;
const logger = createLogger('Phase7');
async function capture(fn) {
  const entries = []; const write = applicationLogWriter.write; const methods = ['log','warn','error'];
  const saved = methods.map(x => console[x]); const level = LoggerService.getLogLevel();
  applicationLogWriter.write = e => entries.push(e); methods.forEach(x => console[x] = () => {});
  try { await fn(entries); } finally { applicationLogWriter.write = write; methods.forEach((x,i)=>console[x]=saved[i]); LoggerService.setLogLevel(level); }
}
function deferred() { let resolve, reject; const promise = new Promise((r,j) => {resolve=r;reject=j;}); return {promise,resolve,reject}; }
test('command outcome preserves exact promise and original error without leaking raw rejection', () => capture(async events => {
  const a = deferred(); const b = deferred(); const err = new Error('RAW_PROXY_SECRET');
  const p1 = runWithLogRoot({sessionId:'session-A'},()=>runWithLogOperation({},()=>observeLifecycle(logger,'session.command.start','start',()=>a.promise)));
  const p2 = runWithLogRoot({sessionId:'session-B'},()=>runWithLogOperation({},()=>observeLifecycle(logger,'session.command.stop','stop',()=>b.promise)));
  assert.equal(p1,a.promise); assert.equal(p2,b.promise);
  a.resolve('original result'); b.reject(err);
  assert.equal(await p1,'original result'); await assert.rejects(p2,e=>e===err);
  assert.equal(events.length,2); assert.equal(events[0].eventType,'session.command.start.completed'); assert.equal(events[0].sessionId,'session-A');
  assert.equal(events[1].eventType,'session.command.stop.failed'); assert.equal(events[1].sessionId,'session-B');
  assert.equal(events[1].reasonCode,'COMMAND_REJECTED'); assert.notEqual(events[0].correlationId,events[1].correlationId);
  assert.ok(!JSON.stringify(events).includes('RAW_PROXY_SECRET'));
}));
test('logging transport exception cannot alter command success or synchronous error',async()=>{
  const bad={event(){throw new Error('transport');}}; const error=new Error('original');
  const p=Promise.resolve(42); assert.equal(observeLifecycle(bad,'session.command.start','start',()=>p),p); assert.equal(await p,42);
  assert.throws(()=>observeLifecycle(bad,'session.command.start','start',()=>{throw error;}),e=>e===error);
});
test('proxy diagnostics preserve only supported scheme and controlled metadata',()=>capture(async events=>{
  const url='socks5://USER_PRIVATE:SECRET_PRIVATE@host-private.invalid:1111';
  assert.equal(proxyScheme(url),'socks5'); assert.equal(proxyScheme('ftp://secret@private.invalid'),'unsupported'); assert.equal(proxyScheme('bad'),'invalid');
  lifecycleEvent(logger,LogLevel.INFO,'engine.proxy.configuration_prepared','connect','Proxy options prepared',{
    proxyScheme:proxyScheme(url),proxyEnabled:true,authenticationConfigured:true,engineType:'baileys',launchStrategy:'chromium-direct'});
  assert.equal(events[0].metadata.proxyScheme,'socks5'); assert.equal(events[0].metadata.launchStrategy,'chromium-direct');
  assert.equal(events[0].metadata.authenticationConfigured,true); assert.ok(!JSON.stringify(events).includes('SECRET_PRIVATE')); assert.ok(!JSON.stringify(events).includes('host-private'));
}));
function broadcaster(update,order) { return new SessionStatusBroadcaster({sessionRepository:{update},logger,
  eventsGateway:{emitSessionStatus(){order.push('ws');}},webhookService:{dispatch(){order.push('webhook'); return Promise.resolve();}}}); }
test('persisted status follows database settlement and distinguishes broadcast state',()=>capture(async events=>{
  const order=[]; const gate=deferred(); let count=0;
  const b=broadcaster(()=>{count++;order.push('db');return count===1?gate.promise:Promise.resolve({affected:1});},order);
  const p=b.updateStatus('S1',SessionStatus.READY); assert.deepEqual(order,['db']); assert.equal(events.length,0);
  gate.resolve({affected:1}); await p; assert.deepEqual(order,['db','ws','webhook']);
  await b.updateStatus('S1',SessionStatus.DISCONNECTED);
  const persisted=events.filter(e=>e.eventType==='session.status.persisted'); assert.equal(persisted.length,2);
  assert.equal(persisted[1].metadata.previousBroadcastStatus,'ready'); assert.equal(persisted[1].metadata.nextStatus,'disconnected');
  assert.equal(persisted[1].metadata.affectedRows,1);
}));
test('no-match, unknown row count and rejected status writes are not reported as persisted',()=>capture(async events=>{
  const order=[]; const error=new Error('original DB error'); const results=[{affected:0},undefined,error,{affected:1}];
  const b=broadcaster(()=>{const r=results.shift();return r===error?Promise.reject(error):Promise.resolve(r);},order);
  await b.updateStatus('S1',SessionStatus.READY); await b.updateStatus('S1',SessionStatus.DISCONNECTED);
  await assert.rejects(b.updateStatus('S1',SessionStatus.READY),e=>e===error);
  await b.updateStatus('S1',SessionStatus.READY);
  assert.deepEqual(events.filter(e=>e.eventType.startsWith('session.status.')).map(e=>e.eventType),[
    'session.status.write_no_match','session.status.write_returned','session.status.write_failed','session.status.persisted']);
}));
test('retired READY write does not touch database or fan out',()=>capture(async events=>{
  const order=[]; const b=broadcaster(()=>{throw new Error('unexpected write');},order);
  await b.updateReady('S1','private-number','private-name',()=>false);
  assert.deepEqual(order,[]); assert.equal(events[0].eventType,'session.status.write_skipped'); assert.equal(events[0].reasonCode,'STALE_ENGINE');
  assert.ok(!JSON.stringify(events).includes('private-number'));
}));
test('observed browser exit preserves old callback identity and explicit code/signal; stale listeners detach',()=>capture(async events=>{
  const supervisor=new BrowserProcessSupervisor(); const old=new EventEmitter(); old.pid=101; const current=new EventEmitter();current.pid=202;
  const owner1={},owner2={}; let existing=0;
  runWithLogRoot({sessionId:'S1',browserInstanceId:'B1'},()=>supervisor.observe(owner1,old,()=>existing++,undefined,
    bindOperationalCallback((code,signal,pid)=>lifecycleEvent(logger,LogLevel.WARN,'engine.browser.process_exited','observeBrowser','Observed exit',{exitCode:code,signal,browserPid:pid}))));
  runWithLogRoot({sessionId:'S2',browserInstanceId:'B2'},()=>old.emit('exit',7,'SIGTERM'));
  assert.equal(existing,1);assert.equal(events[0].browserInstanceId,'B1');assert.equal(events[0].sessionId,'S1');assert.equal(events[0].metadata.exitCode,7);assert.equal(events[0].metadata.signal,'SIGTERM');
  supervisor.observe(owner2,current,()=>existing++,undefined,()=>{throw new Error('observer broken');});
  old.emit('exit',1,null); assert.equal(existing,1); current.emit('exit',0,null); assert.equal(existing,2);
}));
test('proxy-specific reports are classified without attributing ordinary timeout or HTTP failure to proxy',()=>{
  assert.equal(reportedProxyFailure(new Error('Navigation failed: net::ERR_PROXY_CONNECTION_FAILED at https://private.invalid')), 'ERR_PROXY_CONNECTION_FAILED');
  assert.equal(reportedProxyFailure(Object.assign(new Error('failed'),{code:'ERR_PROXY_AUTH_REQUESTED'})), 'ERR_PROXY_AUTH_REQUESTED');
  assert.equal(reportedProxyFailure(new Error('ETIMEDOUT')),undefined);
  assert.equal(reportedProxyFailure(new Error('HTTP 403')),undefined);
  assert.equal(reportedProxyFailure({get code(){throw new Error('getter');}}),undefined);
});
test.after(async()=>{await applicationLogWriter.flush();fs.rmSync(dir,{recursive:true,force:true});});
