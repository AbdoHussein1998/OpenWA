const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'); const fsp=fs.promises;
const path=require('node:path'); const os=require('node:os');
const {randomUUID,createHash}=require('node:crypto');
const {spawnSync}=require('node:child_process');
const ts=require('typescript'); const Module=require('node:module');
const base=path.resolve(__dirname,'../../src/common/services/logging');
const register=`const fs=require('node:fs'),ts=require('typescript');require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,experimentalDecorators:true},fileName:f}).outputText,f);`;
const old=Module._load, oldTs=require.extensions['.ts'];
let m;
try {
 new Function('require',register)(require);
 const deco=()=>()=>{};
 Module._load=function(n,...args){if(n==='@nestjs/common')return {Injectable:deco,Scope:{TRANSIENT:1}};if(n==='@nestjs/typeorm')return {InjectDataSource:deco};if(n==='typeorm')return {Column:deco,Entity:deco,Index:deco,PrimaryGeneratedColumn:deco,PrimaryColumn:deco,LessThan:x=>x,MoreThan:x=>x,MoreThanOrEqual:x=>x,In:x=>x};return old.call(this,n,...args);};
 m=Object.assign({},...['log-segment.manager','log-segment-recovery','log-disk-budget','logging-settings','log-filesystem-archive','log-writer','daily-log-archive.service','log-hot-storage.service'].map(f=>require(base+'/'+f+'.ts')));
}finally{Module._load=old;if(oldTs)require.extensions['.ts']=oldTs;else delete require.extensions['.ts'];}
const day=new Date(Date.now()-86400000).toISOString().slice(0,10);
const record=(extra={})=>({eventId:randomUUID(),timestamp:day+'T12:00:00.000Z',level:'info',message:'test',context:'Test',instanceId:'test',bootId:'test',source:'application',...extra});
const line=x=>JSON.stringify(x)+'\n';
const temp=t=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'log-p6-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;};
const segment=(dir)=>m.newLogSegment(dir,day,'test',randomUUID());
const sha=b=>createHash('sha256').update(b).digest('hex');
const delay=ms=>new Promise(r=>setTimeout(r,ms));

test('owner marker refuses live and unknown writers; Linux child death permits recovery',async t=>{
 const dir=temp(t), live=segment(dir); m.recordSegmentOwner(live.open);fs.writeFileSync(live.open,line(record()));
 assert.equal(await m.quarantineOpen(dir,path.basename(live.open)),false);
 const unknown=segment(dir);fs.writeFileSync(unknown.open,line(record()));assert.equal(await m.quarantineOpen(dir,path.basename(unknown.open)),false);
 const n=segment(dir); const child=spawnSync(process.execPath,['-e',register+`\nconst r=require(${JSON.stringify(base+'/log-segment-recovery.ts')});r.recordSegmentOwner(${JSON.stringify(n.open)});fs.writeFileSync(${JSON.stringify(n.open)},'{}\\n');`],{encoding:'utf8'});
 assert.equal(child.status,0,child.stderr);
 if(process.platform==='linux'&&fs.existsSync(n.open+'.owner')) {assert.equal(await m.quarantineOpen(dir,path.basename(n.open)),true);assert.ok(fs.existsSync(n.quarantine));assert.ok(!fs.existsSync(n.open));}
 assert.equal(await m.quarantineOpen(dir,path.basename(unknown.open),true),true);
});
test('salvage bounded valid lines, retains original, deterministic publication, malformed and oversized evidence counted',async t=>{
 const dir=temp(t), n=segment(dir), a=record(),b=record();const raw=line(a)+'{bad}\n'+'x'.repeat(500000)+'\n'+line(b)+'{"torn":';fs.writeFileSync(n.quarantine,raw);
 const r=await m.recoverQuarantine(dir,path.basename(n.quarantine));assert.equal(r.validRecords,2);assert.equal(r.invalidRecords,3);assert.equal(r.sourceSha,sha(raw));assert.equal(fs.readFileSync(n.quarantine,'utf8'),raw);
 const recovered=path.join(dir,r.recoveredFile);assert.equal(fs.readFileSync(recovered,'utf8'),line(a)+line(b));assert.equal((await m.inspectSegment(recovered,day)).invalid,0);
 assert.deepEqual(await m.recoverQuarantine(dir,path.basename(n.quarantine)),r);
 fs.unlinkSync(n.quarantine+'.recovery.json');const replay=await m.recoverQuarantine(dir,path.basename(n.quarantine));assert.equal(replay.recoveredFile,r.recoveredFile);assert.equal(replay.recoveredSha,r.recoveredSha);
});
test('legacy malformed sealed segment can be isolated; no overwrite of existing quarantine',async t=>{
 const dir=temp(t), name=day+'.test.'+randomUUID()+'.ndjson';const filename=path.join(dir,name);fs.writeFileSync(filename,'{bad}\n');
 assert.equal((await m.inspectSegment(filename,day)).invalid,1);await m.quarantineSealed(dir,name);assert.equal(m.isQuarantinedLogFile(name+'.quarantine'),true);assert.ok(!fs.existsSync(filename));
 fs.writeFileSync(filename,'different');await assert.rejects(m.quarantineSealed(dir,name));assert.equal(fs.readFileSync(filename,'utf8'),'different');
});
test('disk admission preserves critical reserve and free-space threshold',()=>{
 const settings={...m.getArchiveSettings({}),spoolMaxBytes:1000,minFreeBytes:100,diskReserveBytes:200};const sample={spoolBytes:750,freeBytes:400,quarantineBytes:0,sampledAt:0,scanFailed:false};
 assert.equal(m.admission(sample,100,'trace',settings),false);assert.equal(m.admission(sample,100,'error',settings),true);
 assert.equal(m.admission({...sample,freeBytes:150},100,'fatal',settings),false);assert.equal(m.admission({...sample,spoolBytes:999},2,'warn',settings),false);
});
test('writer drops under disk pressure with counters, then resumes after space freed',async t=>{
 const dir=temp(t), old=segment(dir);fs.writeFileSync(old.sealed,Buffer.alloc(1024*1024));
 const env={LOG_SPOOL_MAX_SIZE_MB:'1',LOG_DISK_MIN_FREE_MB:'0',LOG_DISK_SAMPLE_INTERVAL_MS:'100'};const saved=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 try {const w=new m.DailyNdjsonWriter(dir);w.write(record());await w.flush();assert.equal(w.getStatus().diskPressureDropped,1);assert.equal(w.getStatus().writtenEvents,0);fs.unlinkSync(old.sealed);await delay(120);w.write(record());await w.flush();assert.equal(w.getStatus().writtenEvents,1);}finally{for(const [k,v] of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v;}
});
test('cold archive verified atomic publication, retry, chunk reads, and corruption rejection',async t=>{
 const dir=temp(t),src=segment(dir).sealed,raw=line(record())+line(record());fs.writeFileSync(src,raw);const expected=await m.inspectSegment(src,day), id=randomUUID(),cold=path.join(dir,'cold'),cfg=m.getArchiveSettings({});
 const first=await m.writeColdArchive(cold,id,src,expected,cfg);assert.deepEqual(await m.writeColdArchive(cold,id,src,expected,cfg),first);
 const filename=m.coldFilename(cold,id,expected.sha), chunks=[];for await(const b of m.readColdChunks(filename))chunks.push(b);assert.equal(Buffer.concat(chunks).length,first.compressedBytes);assert.equal(require('node:zlib').gunzipSync(Buffer.concat(chunks)).toString(),raw);
 fs.writeFileSync(filename,'not gzip');await assert.rejects(m.writeColdArchive(cold,id,src,expected,cfg));assert.equal(fs.readFileSync(src,'utf8'),raw);assert.equal(fs.readFileSync(filename,'utf8'),'not gzip');
});
test('cold archive capacity refuses new archive without removing source',async t=>{
 const dir=temp(t),src=segment(dir).sealed;fs.writeFileSync(src,line(record()));const expected=await m.inspectSegment(src,day);
 await assert.rejects(m.writeColdArchive(path.join(dir,'cold'),randomUUID(),src,expected,{...m.getArchiveSettings({}),archiveMaxBytes:1}),/capacity/);assert.ok(fs.existsSync(src));
});
test('archive scheduler skips failing files and cooldown; database outage stops pass',async()=>{
 const db={query:async()=>[1]}, svc=new m.DailyLogArchiveService(db);svc.recoverSegments=async()=>{};svc.cleanupRetention=async()=>0;svc.checkStoragePressure=async()=>{};svc.pendingFiles=async()=>['a','b','c'];let calls=[];
 svc.archiveOne=async n=>{calls.push(n);if(n==='a')throw Error('file specific');};await svc.runMaintenance();assert.deepEqual(calls,['a','b','c']);calls=[];await svc.runMaintenance();assert.deepEqual(calls,['b','c']);
 const down=new m.DailyLogArchiveService({query:async()=>{throw Error('offline');}});down.recoverSegments=async()=>{};down.cleanupRetention=async()=>0;down.checkStoragePressure=async()=>{};down.pendingFiles=async()=>['a','b'];calls=[];down.archiveOne=async n=>{calls.push(n);throw Error('offline');};await down.runMaintenance();assert.deepEqual(calls,['a']);
});
test('hot archive backfill advances past corrupt archive and reports coverage gap',async()=>{
 const rows=[{id:'a',dateUtc:day},{id:'b',dateUtc:day}],svc=new m.LogHotStorageService({hotArchivePage:async(_,after)=>rows.filter(r=>r.id>after)});let imported=[];
 svc.call=async()=>false;svc.importArchive=async row=>{imported.push(row.id);if(row.id==='a')throw Error('corrupt');};
 await svc.backfillStep();await svc.backfillStep();await svc.backfillStep();assert.deepEqual(imported,['a','b']);assert.equal(svc.status().failedArchives,1);assert.ok(svc.status().issues.includes('archive_backfill_pending_or_failed'));
});
test('filesystem archive integration commits version 2 only after verified gzip; legacy reader dispatches both',async t=>{
 const dir=temp(t), oldDir=m.applicationLogWriter.directory, oldCold=process.env.LOG_COLD_ARCHIVE_DIR; m.applicationLogWriter.directory=dir;process.env.LOG_COLD_ARCHIVE_DIR=path.join(dir,'cold');
 t.after(()=>{m.applicationLogWriter.directory=oldDir;if(oldCold===undefined)delete process.env.LOG_COLD_ARCHIVE_DIR;else process.env.LOG_COLD_ARCHIVE_DIR=oldCold;});
 const oldDay=new Date(Date.now()-3*86400000).toISOString().slice(0,10), n=m.newLogSegment(dir,oldDay,'test',randomUUID());const raw=line(record({timestamp:oldDay+'T12:00:00.000Z'}));fs.writeFileSync(n.sealed,raw);
 let row={id:randomUUID(),segmentKey:path.basename(n.sealed),dateUtc:oldDay,status:'uploading',archiveVersion:1};let update;
 const builder={update(){return this;},set(x){update=x;return this;},where(){return this;},async execute(){Object.assign(row,update);return {affected:1};}};
 const repo={findOneBy:async()=>null,findOneByOrFail:async()=>row,createQueryBuilder:()=>builder};
 const svc=new m.DailyLogArchiveService({});svc.settings={...svc.settings,filesystemArchive:true};svc.repo=()=>repo;svc.claim=async()=>row;svc.chunks=()=>({delete:async()=>{}});
 await svc.archiveOne(row.segmentKey);assert.equal(row.status,'complete');assert.equal(row.archiveVersion,2);assert.ok(!fs.existsSync(n.sealed));assert.equal(await svc.verifyHotArchive(row),true);
 const compressed=[];for await(const b of svc.compressedChunks(row.id,row))compressed.push(b);assert.equal(require('node:zlib').gunzipSync(Buffer.concat(compressed)).toString(),raw);
 const legacy=Buffer.from('legacy compressed bytes');svc.chunks=()=>({find:async()=>[{content:legacy,sha256:sha(legacy)}]});const v1=[];for await(const b of svc.compressedChunks(randomUUID(),{archiveVersion:1}))v1.push(b);assert.deepEqual(v1,[legacy]);
});
test('retention preserves source awaiting verification and removes expired committed cold file',async t=>{
 const dir=temp(t),oldDir=m.applicationLogWriter.directory,oldCold=process.env.LOG_COLD_ARCHIVE_DIR;m.applicationLogWriter.directory=dir;process.env.LOG_COLD_ARCHIVE_DIR=path.join(dir,'cold');t.after(()=>{m.applicationLogWriter.directory=oldDir;if(oldCold===undefined)delete process.env.LOG_COLD_ARCHIVE_DIR;else process.env.LOG_COLD_ARCHIVE_DIR=oldCold;});
 const oldDay='2000-01-01', n=m.newLogSegment(dir,oldDay,'test',randomUUID()),missing=m.newLogSegment(dir,oldDay,'test',randomUUID());fs.writeFileSync(n.sealed,'evidence');
 const keep={id:'a',segmentKey:path.basename(n.sealed),archiveVersion:1},remove={id:randomUUID(),segmentKey:path.basename(missing.sealed),archiveVersion:2,sha256:'a'.repeat(64)};
 const cold=m.coldFilename(process.env.LOG_COLD_ARCHIVE_DIR,remove.id,remove.sha256);fs.mkdirSync(process.env.LOG_COLD_ARCHIVE_DIR);fs.writeFileSync(cold,'expired');
 let page=0;const deleted=[];const svc=new m.DailyLogArchiveService({transaction:async f=>f({delete:async(entity,where)=>deleted.push(where)})});svc.repo=()=>({find:async()=>page++?[]:[keep,remove]});
 assert.equal(await svc.cleanupRetention(),1);assert.ok(fs.existsSync(n.sealed));assert.ok(!fs.existsSync(cold));assert.equal(deleted.length,2);assert.equal(deleted[1].id,remove.id);
});
