const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const ts = require('typescript');
const os = require('node:os');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logging-phase8-'));
process.env.LOG_ARCHIVE_DIR = dir;
process.env.LOG_STORAGE_LEVEL = 'trace';
const originalLoad = Module._load;
const originalTs = require.extensions['.ts'];
let m;
try {
  Module._load = function (name, ...rest) {
    if (name === '@nestjs/common') return { Injectable: () => target => target, Scope: { TRANSIENT: 1 } };
    return originalLoad.call(this, name, ...rest);
  };
  require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, experimentalDecorators: true }, fileName: filename,
  }).outputText, filename);
  const base = '../../src/common/services/';
  m = { ...require(base+'logger.service.ts'), ...require(base+'request-context.ts'), ...require(base+'logging/log-context.ts'),
    ...require(base+'logging/log-observability.ts'), ...require(base+'logging/log-writer.ts'), ...require(base+'logging/log-resource-monitor.ts'),
    ...require('../../src/common/middleware/request-logging.middleware.ts'), ...require('../../src/common/middleware/request-context.middleware.ts') };
} finally {
  Module._load = originalLoad;
  if (originalTs) require.extensions['.ts'] = originalTs; else delete require.extensions['.ts'];
}
const { LogLevel, LoggerService, createLogger, applicationLogWriter, getOperationalLogContext, runWithLogRoot, runWithJobLogContext,
  requestContextMiddleware, requestLoggingMiddleware, setRequestActor, observeJobAttempt, observeWebhookExchange, dependencyObserver, installationStage, LogResourceMonitor, getResourceSample } = m;
const logger = createLogger('Phase8');
async function capture(fn) {
  const events = []; const write = applicationLogWriter.write; const methods = ['log','warn','error'];
  const saved = methods.map(x => console[x]); const level = LoggerService.getLogLevel();
  applicationLogWriter.write = e => events.push(e); methods.forEach(x => console[x] = () => {});
  try { await fn(events); } finally { applicationLogWriter.write = write; methods.forEach((x,i)=>console[x]=saved[i]); LoggerService.setLogLevel(level); }
}
function request(id, route) {
  const req = { header: () => id, method:'POST', originalUrl:'/PRIVATE?secret=DO_NOT_LOG', body: {password:'BODY_PRIVATE'}, route:route ? {path:route}:undefined };
  const res = Object.assign(new EventEmitter(), { statusCode:200, headersSent:false, writableFinished:false, setHeader(k,v){this[k]=v;} });
  let context;
  requestContextMiddleware(req,res,()=>requestLoggingMiddleware(req,res,()=>{context=getOperationalLogContext(); setRequestActor({apiKeyId:'key-'+id});}));
  return {req,res,context};
}
test('HTTP completion logs exactly once and restores the correct late actor and correlation',()=>capture(async events=>{
  const a=request('r1','/api/sessions/:id'); const b=request('r2','/api/sessions/:id');
  runWithLogRoot({sessionId:'wrong'},()=>{b.res.statusCode=403;b.res.headersSent=true;b.res.writableFinished=true;b.res.emit('finish');b.res.emit('close');a.res.headersSent=true;a.res.writableFinished=true;a.res.emit('finish');});
  assert.equal(events.length,2); assert.equal(events[0].requestId,'r2'); assert.equal(events[0].actorId,'key-r2'); assert.equal(events[0].correlationId,b.context.correlationId); assert.equal(events[0].source,'http'); assert.equal(events[0].metadata.statusCode,403); assert.equal(events[0].metadata.route,'/api/sessions/:id'); assert.equal(events[0].level,'warn'); assert.equal(events[1].requestId,'r1'); assert.equal(events[1].sessionId,undefined); assert.ok(!JSON.stringify(events).includes('PRIVATE'));
}));
test('early parser rejection and aborted response do not invent a route or a status',()=>capture(async events=>{
  const a=request('early'); a.res.statusCode=400;a.res.headersSent=true;a.res.emit('finish');
  const b=request('abort');b.res.emit('close');b.res.emit('finish');
  assert.equal(events[0].metadata.route,'(unmatched)'); assert.equal(events[0].metadata.statusCode,400);assert.equal(events[1].eventType,'http.request.aborted');assert.equal(events[1].metadata.statusCode,undefined);assert.equal(events.length,2);
}));
test('job attempts keep retry identity and preserve rejection without asserting retry was scheduled',()=>capture(async events=>{
  const err=Object.assign(new Error('SECRET_PRIVATE'),{code:'ECONNRESET'});
  const run=(n,fn)=>runWithJobLogContext('ingress-queue','job-1','s1',undefined,()=>observeJobAttempt(logger,'ingress-queue',{attemptsMade:n,opts:{attempts:2}},fn));
  await assert.rejects(run(0,()=>Promise.reject(err)),e=>e===err); assert.equal(await run(1,()=>Promise.resolve(42)),42);
  assert.deepEqual(events.map(e=>e.eventType),['job.attempt.started','job.attempt.failed','job.attempt.started','job.attempt.returned']); assert.equal(events[1].metadata.retryBudgetRemaining,true); assert.equal(events[1].reasonCode,'ECONNRESET');assert.equal(events[1].correlationId,events[3].correlationId);assert.notEqual(events[1].operationId,events[3].operationId);assert.ok(!JSON.stringify(events).includes('SECRET_PRIVATE'));
}));
test('webhook network result is separate from bookkeeping and excludes receiver contents',()=>capture(async events=>{
  const result={status:204,statusText:'PRIVATE'};const err=new Error('HTTP 503: PRIVATE_RECEIVER');
  assert.equal(await observeWebhookExchange(logger,{webhookId:'w1',deliveryMode:'direct'},()=>Promise.resolve(result)),result);
  await assert.rejects(observeWebhookExchange(logger,{webhookId:'w1',deliveryMode:'queued'},()=>Promise.reject(err)),e=>e===err);
  assert.equal(events[0].metadata.statusCode,204);assert.equal(events[1].metadata.statusCode,503);assert.equal(events[1].reasonCode,'HTTP_RESPONSE_REJECTED');assert.ok(!JSON.stringify(events).includes('PRIVATE'));
}));
test('dependency transitions deduplicate repeated observations and detach from unrelated requests',()=>capture(async events=>{
  const report=dependencyObserver(logger,'redis-cache'); const req=request('other');
  runWithLogRoot({sessionId:'unrelated'},()=>{report('down','ECONNREFUSED');report('down','ECONNREFUSED');report('up');});
  assert.equal(events.length,2);assert.equal(events[0].metadata.dependency,'redis-cache');assert.equal(events[1].metadata.previousStatus,'down');assert.equal(events[1].metadata.nextStatus,'up');assert.equal(events[0].sessionId,undefined);assert.equal(events[0].requestId,undefined);req.res.removeAllListeners();
}));
test('installation stage changes are logged without repeated progress, payload or premature activation',()=>capture(async events=>{
  const job={id:'install-1',package:{providerId:'chromium',version:'1.2.3',artifactSha256:'PRIVATE'},state:'fetching',source:'catalog-v3',revision:1,progressPercent:10};
  installationStage(logger,job,'queued');installationStage(logger,{...job,progressPercent:20},'fetching');installationStage(logger,{...job,state:'complete'},'publishing');
  assert.equal(events.length,2);assert.equal(events[0].installationId,'install-1');assert.equal(events[0].browserProviderId,'chromium');assert.equal(events[1].metadata.nextStatus,'complete');assert.equal(events[1].status,'succeeded');assert.ok(!JSON.stringify(events).includes('PRIVATE'));assert.ok(events.every(e=>e.eventType==='browser.install.state_changed'));
}));
test('resource sampler reports cheap counters and stops on destroy',()=>capture(async events=>{
  const monitor=new LogResourceMonitor();monitor.onModuleInit();try {monitor.sample();const sample=getResourceSample();assert.ok(sample.rssBytes>0);assert.ok(sample.queueCapacityBytes>0);assert.equal(events[0].eventType,'infra.resource.sample');assert.ok(Number.isFinite(sample.eventLoopP99Ms));} finally {monitor.onModuleDestroy();} assert.equal(getResourceSample(),undefined);
}));
