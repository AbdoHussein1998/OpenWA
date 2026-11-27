// Tests exercise real filesystem I/O and actual process termination; Nest DI is stubbed only for logger imports.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const ts = require('typescript');
const Module = require('node:module');
const base = path.resolve(__dirname, '../../src/common/services/logging');
const register = `const fs=require('node:fs'),ts=require('typescript'),Module=require('node:module');const old=Module._load;Module._load=function(n,...a){return n==='@nestjs/common'?{Injectable:()=>x=>x,Scope:{TRANSIENT:1}}:old.call(this,n,...a)};require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,experimentalDecorators:true},fileName:f}).outputText,f);`;
const old = Module._load, oldTs = require.extensions['.ts'];
let modules;
try {
  // Reuse child-process loader for standalone smoke tests.
  new Function('require', register)(require);
  modules = {...require(base+'/log-writer.ts'), ...require(base+'/logging-settings.ts'), ...require(base+'/log-priority-buffer.ts'), ...require(base+'/log-segment.manager.ts')};
} finally { Module._load=old; if(oldTs) require.extensions['.ts']=oldTs;else delete require.extensions['.ts']; }
const { DailyNdjsonWriter, getWriterSettings, LogPriorityBuffer, isSealedLogFile, isOpenLogFile, isPendingArchiveFile, isQuarantinedLogFile } = modules;
const defaults = getWriterSettings({});
const tmp = t => { const d=fs.mkdtempSync(path.join(os.tmpdir(),'log-p4-'));t.after(()=>fs.rmSync(d,{recursive:true,force:true}));return d; };
const entry=(level='info', message='test', timestamp=new Date().toISOString())=>({eventId:randomUUID(),timestamp,level,context:'Test',source:'application',message,instanceId:'test',bootId:'test'});
const all=(dir, filter=isSealedLogFile)=>fs.readdirSync(dir).filter(filter).flatMap(f=>fs.readFileSync(path.join(dir,f),'utf8').trim().split('\n').filter(Boolean).map(JSON.parse));
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn, timeout=3000){const end=Date.now()+timeout;while(!fn()){if(Date.now()>end)throw Error('condition timed out');await wait(10);}}

test('priority buffer reserves capacity, evicts low ranks, preserves FIFO and charges in-flight record',()=>{
  const drops=[]; const q=new LogPriorityBuffer(1200,400,l=>drops.push(l));
  const rec=(level,id)=>({level,day:'2026-11-24',content:Buffer.from(id.padEnd(100))});
  assert.ok(q.offer(rec('trace','a')));assert.ok(q.offer(rec('debug','b')));assert.equal(q.offer(rec('trace','c')),false);
  assert.ok(q.offer(rec('warn','d')));assert.ok(q.offer(rec('error','e')));assert.deepEqual(drops,['trace','trace']);
  assert.equal(q.take().level,'debug'); const charged=q.bytes; assert.ok(charged<=1200);
  assert.equal(q.offer(rec('trace','f')),false);assert.equal(q.bytes,charged);q.complete();
  assert.equal(q.take().level,'warn');q.complete();assert.equal(q.take().level,'error');q.complete();assert.equal(q.bytes,0);
});
test('burst drops TRACE before critical events and maintains bounded charged memory',async t=>{
  const dir=tmp(t); const w=new DailyNdjsonWriter(dir,{...defaults,maxQueueBytes:4096,reserveBytes:1024});
  for(let i=0;i<100;i++)w.write(entry('trace','a'.repeat(300)));
  const critical=entry('error','critical');w.write(critical);w.write(entry('warn','warning'));
  const status=w.getStatus();assert.ok(status.queueBytes<=4096);assert.ok(status.droppedByLevel.trace>0);assert.equal(status.droppedByLevel.error,0);assert.equal(status.droppedByLevel.warn,0);
  await w.flush();const records=all(dir);assert.ok(records.some(e=>e.eventId===critical.eventId));assert.equal(w.getStatus().queueBytes,0);
});
test('size, UTC boundary, and time rotation seal independently and keep unique segment names',async t=>{
  const dir=tmp(t);const w=new DailyNdjsonWriter(dir,{...defaults,maxSegmentBytes:1400,rotationMs:50,syncIntervalMs:20});
  for(let i=0;i<5;i++)w.write(entry('info','x'.repeat(400)));await w.flush();
  assert.ok(fs.readdirSync(dir).filter(isSealedLogFile).length>=3);assert.equal(all(dir).length,5);
  w.write(entry());await until(()=>fs.readdirSync(dir).some(isOpenLogFile));await until(()=>!fs.readdirSync(dir).some(isOpenLogFile));
  const yesterday=new Date(Date.now()-86400000).toISOString();w.write(entry('info','old',yesterday));w.write(entry('info','new'));await w.flush();
  assert.equal(all(dir).length,8);for(const file of fs.readdirSync(dir).filter(isSealedLogFile)){assert.ok(fs.statSync(path.join(dir,file)).size<=1400);}
  assert.ok(fs.readdirSync(dir).some(f=>isPendingArchiveFile(f,new Date().toISOString().slice(0,10))));
});
test('separate writers use exclusive names; open files and quarantine cannot be archived',async t=>{
  const dir=tmp(t);const a=new DailyNdjsonWriter(dir),b=new DailyNdjsonWriter(dir);a.write(entry());b.write(entry());
  await until(()=>fs.readdirSync(dir).filter(isOpenLogFile).length===2);assert.equal(fs.readdirSync(dir).filter(f=>isPendingArchiveFile(f,'9999-01-01')).length,0);
  await a.flush();assert.equal(fs.readdirSync(dir).filter(isOpenLogFile).length,1);await b.flush();assert.equal(all(dir).length,2);
  const old=`2026-01-01.test.${randomUUID()}.ndjson`;assert.equal(isPendingArchiveFile(old,'2026-02-01'),true);
  const file=fs.readdirSync(dir)[0];assert.equal(isQuarantinedLogFile(file+'.quarantine'),true);assert.equal(isPendingArchiveFile(file+'.quarantine','9999-01-01'),false);
});
test('open failure retains charged record and automatically recovers after filesystem repair',async t=>{
  const root=tmp(t),dir=path.join(root,'spool');fs.writeFileSync(dir,'not a directory');
  const w=new DailyNdjsonWriter(dir,{...defaults,retryMs:30});const e=entry('error');w.write(e);
  await until(()=>w.getStatus().writeFailures>0);assert.equal(w.getStatus().queuedEvents,1);assert.equal(w.getStatus().dropped,0);
  fs.unlinkSync(dir);fs.mkdirSync(dir);await until(()=>w.getStatus().writtenEvents===1);await w.flush();assert.equal(all(dir)[0].eventId,e.eventId);
});
test('partial write failure quarantines segment and counts uncertain lost record; next record recovers',async t=>{
  const dir=tmp(t);const w=new DailyNdjsonWriter(dir,{...defaults,retryMs:30});w.write(entry());await until(()=>w.getStatus().writtenEvents===1);
  // Fault injection only at the real active FileHandle: write a partial record then throw.
  const handle=w.active.handle;const original=handle.write.bind(handle);let injected=false;
  handle.write=async (buf,off,len,pos)=>{if(!injected){injected=true;await original(buf,off,Math.min(10,len),pos);throw Object.assign(Error('simulated disk failure'),{code:'ENOSPC'});}return original(buf,off,len,pos);};
  w.write(entry('error'));const survivor=entry('warn');w.write(survivor);
  await until(()=>w.getStatus().uncertainSegments===1);await until(()=>w.getStatus().writtenEvents===2);await w.flush();
  assert.equal(w.getStatus().droppedByLevel.error,1);assert.equal(w.getStatus().quarantineFiles,1);assert.equal(all(dir)[0].eventId,survivor.eventId);
});
test('bounded flush returns false on slow I/O without changing queue accounting',async t=>{
  const dir=tmp(t);const w=new DailyNdjsonWriter(dir);w.write(entry());await until(()=>w.getStatus().writtenEvents===1);
  const handle=w.active.handle;const sync=handle.sync.bind(handle);handle.sync=async()=>{await wait(80);return sync();};
  assert.equal(await w.flushWithin(10),false);await until(()=>!w.getActiveFile() && fs.readdirSync(dir).some(isSealedLogFile));assert.equal(all(dir).length,1);
});
test('fatal record survives real uncaught exception and process exits 1, with secrets redacted',t=>{
  const dir=tmp(t);const logger=path.resolve(base,'../logger.service.ts'),monitor=path.resolve(base,'../../../config/process-error-monitor.ts');
  const result=spawnSync(process.execPath,['-e',register+`\nconst {createLogger}=require(${JSON.stringify(logger)});const {registerUncaughtExceptionMonitor}=require(${JSON.stringify(monitor)});registerUncaughtExceptionMonitor(createLogger('CrashTest'));setImmediate(()=>{throw new Error('password=FATAL_SECRET')});`],{env:{...process.env,LOG_ARCHIVE_DIR:dir,LOG_CRASH_PERSISTENCE_ENABLED:'true'},encoding:'utf8',timeout:10000});
  assert.equal(result.status,1,result.stderr);const logs=all(dir);assert.equal(logs.length,1);assert.equal(logs[0].level,'fatal');assert.equal(logs[0].reasonCode,'UNCAUGHT_EXCEPTION');assert.doesNotMatch(JSON.stringify(logs),/FATAL_SECRET/);
});
test('bootstrap fatal persists before teardown, invokes flush, preserves exit code',t=>{
  const dir=tmp(t),logger=path.resolve(base,'../logger.service.ts'),bootstrap=path.resolve(base,'../../../config/bootstrap-fatal.ts');
  const result=spawnSync(process.execPath,['-e',register+`\nconst {createLogger}=require(${JSON.stringify(logger)});const {runBootstrapOrExit}=require(${JSON.stringify(bootstrap)});const {applicationLogWriter}=require(${JSON.stringify(base+'/log-writer.ts')});const log=createLogger('Bootstrap');void runBootstrapOrExit(async()=>{throw Error('startup failure')},{logger:log,closeApp:async()=>log.log('teardown complete'),flushLogs:()=>applicationLogWriter.flushWithin()});`],{env:{...process.env,LOG_ARCHIVE_DIR:dir,LOG_CRASH_PERSISTENCE_ENABLED:'true'},encoding:'utf8',timeout:10000});
  assert.equal(result.status,1,result.stderr);const records=all(dir);assert.ok(records.some(e=>e.level==='fatal'&&e.reasonCode==='BOOTSTRAP_FATAL'));assert.ok(records.some(e=>e.message==='teardown complete'));
});
test('legacy archive discovery excludes open segments and current-day reader sorts rotated files',t=>{
  const dir=tmp(t), archive=path.resolve(base,'daily-log-archive.service.ts');
  const child=register+`\nconst oldLoad=Module._load;Module._load=function(n,...a){const deco=()=>()=>{};if(n==='@nestjs/typeorm')return {InjectDataSource:deco};if(n==='typeorm')return {Column:deco,Entity:deco,Index:deco,PrimaryGeneratedColumn:deco,PrimaryColumn:deco};return oldLoad.call(this,n,...a)};
const assert=require('node:assert/strict');const path=require('node:path');const {randomUUID}=require('node:crypto');const {DailyLogArchiveService}=require(${JSON.stringify(archive)});const {applicationLogWriter:w}=require(${JSON.stringify(base+'/log-writer.ts')});const {newLogSegment}=require(${JSON.stringify(base+'/log-segment.manager.ts')});
(async()=>{const dir=w.directory,day=new Date().toISOString().slice(0,10),prior=new Date(Date.now()-86400000).toISOString().slice(0,10);const name=()=>randomUUID();const older=newLogSegment(dir,prior,'instance',name());fs.writeFileSync(older.sealed,'');fs.writeFileSync(newLogSegment(dir,prior,'instance',name()).open,'');const legacy=prior+'.instance.'+name()+'.ndjson';fs.writeFileSync(path.join(dir,legacy),'');
const records=[{timestamp:day+'T02:00:00.000Z',eventId:'new',sessionId:'s1'},{timestamp:day+'T01:00:00.000Z',eventId:'old',sessionId:'s1'},{timestamp:day+'T03:00:00.000Z',eventId:'live',sessionId:'s1'}];for(let i=0;i<records.length;i++){const n=newLogSegment(dir,day,'instance',name());fs.writeFileSync(i===2?n.open:n.sealed,JSON.stringify(records[i])+'\\n');}const svc=new DailyLogArchiveService({});assert.deepEqual((await svc.pendingFiles()).sort(),[path.basename(older.sealed),legacy].sort());assert.deepEqual((await svc.currentDay(2,'s1')).map(e=>e.eventId),['new','live']);})().catch(e=>{console.error(e);process.exitCode=1;});`;
  const result=spawnSync(process.execPath,['-e',child],{env:{...process.env,LOG_ARCHIVE_DIR:dir},encoding:'utf8',timeout:10000});assert.equal(result.status,0,result.stderr);
});
