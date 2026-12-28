// Real SQLite via Node 22's built-in driver for portable core verification.
// Production uses the application's already-required better-sqlite3 driver in a worker.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const ts=require('typescript');
const {Worker}=require('node:worker_threads');
const base=path.resolve(__dirname,'../../src/common/services/logging');
const old=require.extensions['.ts'];
require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},fileName:f}).outputText,f);
const {HotLogStorage,frameLogChunk}=require(base+'/log-hot-storage.ts');
const {getHotLogSettings,hotSourceCutoffDay}=require(base+'/logging-settings.ts');
const {parseHotQuery}=require(base+'/log-hot-query.ts');
const {newLogSegment}=require(base+'/log-segment.manager.ts');
if(old)require.extensions['.ts']=old;else delete require.extensions['.ts'];
const now=Date.parse('2026-11-24T03:00:00.000Z');
const cfg=getHotLogSettings({});
const iso=ms=>new Date(ms).toISOString();
const day=ms=>iso(ms).slice(0,10);
const entry=(ms,fields={})=>({eventId:randomUUID(),timestamp:iso(ms),level:'info',context:'Test',source:'application',message:'test',instanceId:'test',bootId:'boot',...fields});
const lines=(...entries)=>entries.map(e=>JSON.stringify(e)+'\n').join('');
function setup(t,settings=cfg){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'log-p5-'));const stores=[];t.logStores=stores;t.after(()=>{for(const s of stores)s.close();fs.rmSync(dir,{recursive:true,force:true});});const file=path.join(dir,'hot.sqlite');const db=new DatabaseSync(file);const store=new HotLogStorage(db,settings);return {dir,file,db,store};}
function fileFor(dir,ms){return newLogSegment(dir,day(ms),'test',randomUUID());}
function query(store,raw={}){return store.query(parseHotQuery(raw,24,now));}
function close(t,store){t.logStores.push(store);}

test('rolling window spans midnight, indexes V1/V2, filters exact structured fields',t=>{
 const {dir,store}=setup(t);close(t,store);
 const a=entry(now-23*3600000,{sessionId:'s1',level:'error',error:{code:'ETIMEDOUT'},correlationId:'c1'}),b=entry(now-1000,{schemaVersion:2,sequenceNumber:2,sessionId:'s1',component:'Browser'}),c=entry(now-25*3600000),d=entry(now-1000,{sessionId:'s2'});
 fs.writeFileSync(fileFor(dir,Date.parse(a.timestamp)).sealed,lines(a,c));fs.writeFileSync(fileFor(dir,now).sealed,lines(b,d));
 store.scan(dir,now);assert.equal(query(store).events.length,3);assert.deepEqual(query(store,{sessionId:'s1',level:'error',errorCode:'ETIMEDOUT',correlationId:'c1'}).events,[a]);assert.deepEqual(query(store,{component:'Browser'}).events,[b]);
});
test('active file retains incomplete suffix, resumes after append and rename without duplicates',t=>{
 const {dir,db,store}=setup(t);close(t,store);const n=fileFor(dir,now);const a=entry(now-2000),b=entry(now-1000);const serialized=lines(b);fs.writeFileSync(n.open,lines(a)+serialized.slice(0,17));
 assert.equal(store.scan(dir,now).pendingFiles,1);assert.deepEqual(query(store).events,[a]);
 fs.appendFileSync(n.open,serialized.slice(17));fs.renameSync(n.open,n.sealed);store.scan(dir,now);store.scan(dir,now);
 assert.equal(query(store).events.length,2);assert.equal(db.prepare('select count(*) n from log_ingestion_checkpoints').get().n,1);
});
test('checkpoint and inserts rollback together and replay idempotently after reopen',t=>{
 const {dir,file,db,store}=setup(t);const n=fileFor(dir,now),a=entry(now-1000);fs.writeFileSync(n.sealed,lines(a));
 db.exec("CREATE TRIGGER abort_cp BEFORE INSERT ON log_ingestion_checkpoints BEGIN SELECT RAISE(ABORT,'checkpoint fail'); END;");
 try{store.scan(dir,now);}catch{} assert.equal(db.prepare('select count(*) n from log_events').get().n,0);
 db.exec('DROP TRIGGER abort_cp');store.scan(dir,now);store.close();
 const reopened=new HotLogStorage(new DatabaseSync(file),cfg);close(t,reopened);reopened.scan(dir,now);assert.deepEqual(query(reopened).events,[a]);
});
test('corrupt, oversized and torn records are bounded, valid records survive quarantine',t=>{
 const {dir,store}=setup(t);close(t,store);const n=fileFor(dir,now),a=entry(now-1000),b=entry(now-2000);
 fs.writeFileSync(n.quarantine,lines(a)+'{broken}\n'+'x'.repeat(600000)+'\n'+lines(b)+'{"torn":');
 for(let i=0;i<6;i++)store.scan(dir,now);assert.equal(query(store).events.length,2);const health=store.status(now);assert.equal(health.invalidRecords,3);assert.equal(health.quarantineFiles,1);
 assert.equal(frameLogChunk(Buffer.from('partial')).consumed,0);
});
test('verified archive replay deduplicates disk events; durable completion marker survives restart',t=>{
 const {dir,file,store}=setup(t);const a=entry(now-1000),b=entry(now-2000);fs.writeFileSync(fileFor(dir,now).sealed,lines(a));store.scan(dir,now);
 assert.equal(store.archiveDone('archive1'),false);assert.equal(store.archiveBatch(day(now),[JSON.stringify(a),JSON.stringify(b)],now),0);store.finishArchive('archive1',day(now),0);store.close();
 const reopened=new HotLogStorage(new DatabaseSync(file),cfg);close(t,reopened);assert.equal(reopened.archiveDone('archive1'),true);assert.equal(query(reopened).events.length,2);
});
test('cursor freezes range and insert snapshot; same timestamp ordered by boot and sequence',t=>{
 const {dir,store}=setup(t);close(t,store);const a=entry(now-1000,{sequenceNumber:1}),b=entry(now-1000,{sequenceNumber:2}),c=entry(now-1000,{sequenceNumber:3});const n=fileFor(dir,now);fs.writeFileSync(n.open,lines(a,b,c));store.scan(dir,now);
 const first=query(store,{limit:'2'});assert.deepEqual(first.events,[c,b]);assert.ok(first.nextCursor);
 fs.appendFileSync(n.open,lines(entry(now-1500,{sequenceNumber:4})));store.scan(dir,now);
 const second=store.query(parseHotQuery({limit:'2',cursor:first.nextCursor},24,now+1000));assert.deepEqual(second.events,[a]);assert.equal(second.nextCursor,null);
 assert.throws(()=>parseHotQuery({cursor:first.nextCursor,sessionId:'other'},24,now));
});
test('retention excludes old events immediately and bounded cleanup removes expired rows',t=>{
 const {dir,db,store}=setup(t);close(t,store);const a=entry(now-1000);fs.writeFileSync(fileFor(dir,now).sealed,lines(a));store.scan(dir,now);
 const later=now+25*3600000;assert.equal(store.query(parseHotQuery({},24,later)).events.length,0);store.prune(later);assert.equal(db.prepare('select count(*) n from log_events').get().n,0);
});
test('query validation rejects invalid dates, duplicate values, injection and oversized pages',()=>{
 for(const raw of [{level:'bogus'},{sessionId:['a','b']},{sessionId:"a' OR 1=1"},{limit:'1001'},{from:'2026-02-30T00:00:00Z',to:iso(now)},{range:'7d'},{from:iso(now-1000)},{cursor:'bad'}])assert.throws(()=>parseHotQuery(raw,24,now));
 assert.equal(parseHotQuery({from:iso(now-1000),to:iso(now)},24,now).limit,200);assert.equal(hotSourceCutoffDay(now),day(now-86400000-300000));
});
test('real worker protocol and on-disk WAL database with test SQLite adapter',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'log-p5-worker-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const out=path.join(dir,'compiled');fs.mkdirSync(out);
 for(const name of ['log-hot-storage.worker','log-hot-storage','log-hot-storage.schema','log-incident.service','log-incident.schema','log-incident-classifier','log-hot-query','log-entry.interface','log-segment.manager','logging-settings']){
  fs.writeFileSync(path.join(out,name+'.js'),ts.transpileModule(fs.readFileSync(path.join(base,name+'.ts'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText);
 }
 const adapter=path.join(out,'node_modules','better-sqlite3');fs.mkdirSync(adapter,{recursive:true});fs.writeFileSync(path.join(adapter,'index.js'),"module.exports=require('node:sqlite').DatabaseSync;\n");
 const filename=path.join(dir,'hot','application-logs.sqlite');const a=entry(Date.now()-1000);fs.writeFileSync(fileFor(dir,Date.parse(a.timestamp)).sealed,lines(a));
 const worker=new Worker(path.join(out,'log-hot-storage.worker.js'),{workerData:{filename,settings:cfg}});let seq=0;
 try{
  const rpc=command=>new Promise((resolve,reject)=>{const id=++seq;const timeout=setTimeout(()=>{cleanup();reject(Error('timeout'));},5000);const cleanup=()=>{clearTimeout(timeout);worker.off('message',onMessage);worker.off('error',onError);};const onError=e=>{cleanup();reject(e);};const onMessage=r=>{if(r.id!==id)return;cleanup();r.ok?resolve(r.result):reject(Error('worker failed'));};worker.on('message',onMessage);worker.on('error',onError);worker.postMessage({id,command});});
  await rpc({kind:'scan',directory:dir});const found=await rpc({kind:'query',query:parseHotQuery({},24)});assert.deepEqual(found.events,[a]);assert.ok(fs.existsSync(filename));
 }finally{await worker.terminate();}
});
