const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');const os=require('node:os');const path=require('node:path');
const {randomUUID}=require('node:crypto');const {DatabaseSync}=require('node:sqlite');const {Worker}=require('node:worker_threads');const ts=require('typescript');
const base=path.resolve(__dirname,'../../src/common/services/logging');
const old=require.extensions['.ts'];require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},fileName:f}).outputText,f);
const {HotLogStorage}=require(base+'/log-hot-storage.ts');
const {getHotLogSettings,getIncidentLogSettings}=require(base+'/logging-settings.ts');
const {parseIncidentQuery}=require(base+'/log-incident-query.ts');
const {parseHotQuery}=require(base+'/log-hot-query.ts');
const {classifyIncidentEvent}=require(base+'/log-incident-classifier.ts');
const {HOT_SCHEMA}=require(base+'/log-hot-storage.schema.ts');
const {sanitizeLogMetadata}=require(base+'/log-sanitizer.ts');
if(old)require.extensions['.ts']=old;else delete require.extensions['.ts'];
const now=Date.parse('2026-11-24T13:00:00Z');const day=new Date(now).toISOString().slice(0,10);
const event=(eventType,sec,fields={})=>({eventId:randomUUID(),timestamp:new Date(now+sec*1000).toISOString(),level:'warn',eventType,context:'Test',source:'engine',message:'not copied',instanceId:'node1',bootId:'boot1',sessionId:'session1',correlationId:'corr1',engineGenerationId:'gen1',browserInstanceId:'browser1',...fields});
const settings=getHotLogSettings({});const incSettings=getIncidentLogSettings({});
function setup(t,opts=incSettings){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'log-p9-'));const file=path.join(dir,'hot.sqlite');let db=new DatabaseSync(file),store=new HotLogStorage(db,settings,opts);t.after(()=>{try{store.close()}catch{}fs.rmSync(dir,{recursive:true,force:true})});return {dir,file,get db(){return db},get store(){return store},reopen(){store.close();db=new DatabaseSync(file);store=new HotLogStorage(db,settings,opts);}};}
function ingest(store,...events){assert.equal(store.archiveBatch(day,events.map(e=>JSON.stringify(e)),now),0);store.incidents.project();}
function list(store,raw={},at=now){return store.incidents.list(parseIncidentQuery(raw),at).incidents;}

test('browser death, disconnect, reconnect and READY form one incident; raw evidence unchanged',t=>{
 const {db,store}=setup(t);const exit=event('engine.browser.process_exited',-20),death=event('engine.browser.death_observed',-19),disconnect=event('session.engine.disconnection_confirmed',-18),attempt=event('session.reconnect.attempt_started',-12,{operationId:'op1'}),ready=event('session.engine.ready',-5,{engineGenerationId:'gen2',browserInstanceId:'browser2',level:'info'});
 ingest(store,exit,death,disconnect,attempt,ready);const [incident]=list(store);assert.equal(list(store).length,1);assert.equal(incident.category,'BROWSER_RUNTIME_FAILURE');assert.equal(incident.status,'resolved');assert.equal(incident.occurrenceCount,2);assert.equal(incident.recoveryAttempts,1);assert.equal(incident.observedRecoveryMs,14000);assert.equal(incident.confirmedCause,null);
 const detail=store.incidents.detail(incident.incidentId,100,now);assert.equal(detail.evidence.length,5);assert.equal(detail.evidence[0].eventId,exit.eventId);assert.ok(!JSON.stringify(detail).includes('not copied'));
 assert.deepEqual(JSON.parse(db.prepare('SELECT record FROM log_events WHERE event_id=?').get(death.eventId).record),death);
 const indexed=store.query(parseHotQuery({incidentId:incident.incidentId},24,now));assert.equal(indexed.events.length,5);assert.equal(indexed.events[0].incidentId,incident.incidentId);
});
test('normal exits, unfenced disconnect, initialize returned, generic errors do not open or resolve incidents',t=>{
 const {store}=setup(t);ingest(store,event('engine.browser.process_exited',-20),event('session.engine.disconnected',-19),event('application.log',-18,{level:'error'}));assert.equal(list(store).length,0);
 ingest(store,event('session.engine.disconnection_confirmed',-10),event('session.engine.initialize_returned',-9),event('session.engine.ready_callback',-8));assert.equal(list(store)[0].status,'open');
});
test('concurrent sessions, distinct workflows and stale generations remain isolated',t=>{
 const {store}=setup(t);ingest(store,event('session.engine.disconnection_confirmed',-30),event('session.engine.disconnection_confirmed',-29,{sessionId:'session2'}),event('session.engine.initialize_failed',-28,{engineGenerationId:'gen2'}),event('session.engine.ready',-20),event('session.engine.ready',-19,{correlationId:'unrelated',engineGenerationId:'gen3'}));assert.equal(list(store).length,2);assert.ok(list(store).every(x=>x.status==='open'));
 ingest(store,event('session.engine.ready',-10,{engineGenerationId:'gen3'}),event('engine.browser.death_observed',-9),event('session.engine.disconnection_confirmed',-8,{engineGenerationId:'gen3'}));const rows=list(store);assert.equal(rows.length,3);assert.equal(rows.filter(x=>x.status==='resolved').length,1);assert.equal(rows.filter(x=>x.status==='open').length,2);
});
test('late archive records reconcile chronologically and restart replay does not duplicate evidence',t=>{
 const f=setup(t);const a=event('engine.browser.death_observed',-30),b=event('session.engine.ready',-10,{engineGenerationId:'gen2'});
 ingest(f.store,b);assert.equal(list(f.store).length,0);ingest(f.store,a);const first=list(f.store)[0];assert.equal(first.status,'resolved');assert.equal(first.observedRecoveryMs,20000);f.reopen();ingest(f.store,a,b);assert.deepEqual(list(f.store),[first]);assert.equal(f.store.incidents.detail(first.incidentId,100,now).evidence.length,2);
});
test('projection rollback is isolated from raw log ingestion and recovers from checkpoint',t=>{
 const {db,store}=setup(t);const a=event('session.engine.disconnection_confirmed',-10);store.archiveBatch(day,[JSON.stringify(a)],now);db.exec("CREATE TRIGGER fail_incident BEFORE INSERT ON log_incidents BEGIN SELECT RAISE(ABORT,'injected'); END");assert.throws(()=>store.incidents.project());assert.equal(store.incidents.status().cursor,0);assert.equal(db.prepare('SELECT count(*) n FROM log_incident_evidence').get().n,0);assert.equal(store.query(parseHotQuery({},24,now)).events.length,1);db.exec('DROP TRIGGER fail_incident');store.incidents.project();assert.equal(list(store).length,1);
});
test('dependency state, install journal and resource pressure/loss use separate evidence scopes',t=>{
 const {store}=setup(t);const dep=(state,sec,dependency='redis-cache',extra={})=>event('infra.dependency.state_changed',sec,{sessionId:undefined,correlationId:undefined,engineGenerationId:undefined,metadata:{dependency,nextStatus:state},...extra});
 const install=(state,sec)=>event('browser.install.state_changed',sec,{sessionId:undefined,installationId:'install1',metadata:{nextStatus:state}});
 ingest(store,dep('error_observed',-30),dep('down',-29),dep('up',-28,'redis-cache',{bootId:'boot2'}),dep('down',-27,'mainDatabase'),dep('up',-26),install('failed',-25),install('staging',-24),install('complete',-23),event('infra.resource.pressure_changed',-22,{metadata:{pressure:true,loss:true}}),event('infra.resource.pressure_changed',-21,{metadata:{pressure:false,loss:false}}));
 const rows=list(store);assert.equal(rows.length,5);assert.equal(rows.find(x=>x.category==='REDIS_UNAVAILABLE').status,'resolved');assert.equal(rows.find(x=>x.category==='DATABASE_UNAVAILABLE').status,'open');assert.equal(rows.find(x=>x.category==='PLUGIN_INSTALLATION_FAILURE').status,'resolved');assert.equal(rows.find(x=>x.category==='RESOURCE_PRESSURE').status,'resolved');assert.equal(rows.find(x=>x.category==='LOGGING_DEGRADED').status,'open');
});
test('webhook delivery identity isolates failures; success before exhaustion prevents false failure',t=>{
 const {store}=setup(t);const w=(type,sec,deliveryId)=>event(type,sec,{metadata:{webhookId:'wh1',deliveryId}});
 ingest(store,w('webhook.http.failed',-40,'a'),w('webhook.delivery.exhausted',-39,'a'),w('webhook.http.succeeded',-38,'b'),w('webhook.delivery.exhausted',-37,'b'));assert.equal(list(store).length,1);assert.equal(list(store)[0].status,'unresolved');ingest(store,w('webhook.http.succeeded',-10,'a'));assert.equal(list(store)[0].status,'resolved');assert.equal(sanitizeLogMetadata({deliveryId:'id1',password:'secret'}).deliveryId,'id1');
});
test('retention preserves summaries beyond hot history and records unprojected expiration',t=>{
 const {store}=setup(t);ingest(store,event('session.engine.disconnection_confirmed',-100));const id=list(store)[0].incidentId;store.archiveBatch(day,[JSON.stringify(event('session.engine.disconnection_confirmed',-90,{sessionId:'lost'}))],now);
 store.prune(now+2*86400000);assert.equal(store.incidents.status().lostRows,1);assert.equal(list(store,{},now+2*86400000).length,1);assert.ok(store.incidents.detail(id,100,now+2*86400000));store.incidents.prune(now+(incSettings.retentionDays+1)*86400000);assert.equal(list(store,{},now+(incSettings.retentionDays+1)*86400000).length,0);assert.equal(store.incidents.detail(id,100,now+(incSettings.retentionDays+1)*86400000),null);
});
test('scope cap is explicit; validated list filters and keyset cursors',t=>{
 const {store}=setup(t,{...incSettings,maxScopeEvidence:32});ingest(store,...Array.from({length:35},(_,i)=>event('session.engine.disconnection_confirmed',-100+i)),event('session.engine.disconnection_confirmed',-10,{sessionId:'session2'}));assert.equal(store.incidents.status().overflowScopes,1);assert.equal(list(store,{sessionId:'session1'})[0].partial,true);const first=store.incidents.list(parseIncidentQuery({limit:'1'}),now);assert.ok(first.nextCursor);const second=store.incidents.list(parseIncidentQuery({limit:'1',cursor:first.nextCursor}),now);assert.notEqual(first.incidents[0].incidentId,second.incidents[0].incidentId);for(const raw of [{status:'invalid'},{category:'bad'},{limit:'101'},{sessionId:['a','b']},{cursor:'bad'}])assert.throws(()=>parseIncidentQuery(raw));
});
test('additive migration from phase 8 hot schema and disable option',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'log-p9-migrate-'));const file=path.join(dir,'db');let db=new DatabaseSync(file);db.exec(HOT_SCHEMA+'PRAGMA user_version=1');db.close();db=new DatabaseSync(file);const store=new HotLogStorage(db,settings,{...incSettings,enabled:false});t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});});assert.equal(db.prepare('PRAGMA user_version').get().user_version,2);ingest(store,event('session.engine.disconnection_confirmed',-10));assert.equal(list(store).length,0);assert.equal(store.query(parseHotQuery({},24,now)).events.length,1);
});
