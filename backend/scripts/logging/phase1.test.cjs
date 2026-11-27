'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {inventory}=require('./inventory.cjs');
const {measure}=require('./spool-baseline.cjs');
async function temp(t){const d=await fs.mkdtemp(path.join(os.tmpdir(),'logging-phase1-'));t.after(()=>fs.rm(d,{recursive:true,force:true}));return d;}
test('inventory excludes tests and comments and distinguishes literal and dynamic metadata',async t=>{
 const d=await temp(t);await fs.writeFile(path.join(d,'test.spec.ts'),"console.log('ignore');");
 await fs.writeFile(path.join(d,'main.ts'),`import {createLogger as make} from './logger';\nconst audit=make('A');\n// console.log('ignore');\naudit.event(LogLevel.INFO,'sample.event','probe','SYNTHETIC_SECRET',{sessionId:'secret-value',...details});\naudit.event(LogLevel.INFO,eventName,'probe','msg',details);\naudit.warn('warn');\nprocess.stderr.write('fallback');`);
 const r=inventory(d);assert.equal(r.sourceFiles,1);assert.equal(r.structured.calls,2);assert.equal(r.structured.dynamicEvents,1);assert.equal(r.counts['factory.custom'],1);assert.equal(r.counts['output.stdio'],1);assert.deepEqual(r.rows.find(x=>x.eventType==='sample.event').metadata,{keys:['sessionId'],dynamic:true});assert.ok(!JSON.stringify(r).includes('SYNTHETIC_SECRET'));assert.ok(!JSON.stringify(r).includes('secret-value'));
});
test('baseline aggregates bounded lines, half-open time window, and never emits content',async t=>{
 const d=await temp(t),p=path.join(d,'snapshot.ndjson');const from=Date.parse('2026-11-23T00:00:00Z'),to=from+86400000;
 const line=(ts,level)=>JSON.stringify({timestamp:new Date(ts).toISOString(),level,sessionId:'SECRET_ID',message:'SECRET_CONTENT'})+'\n';
 await fs.writeFile(p,line(from,'info')+line(to-1,'error')+line(to,'trace')+'invalid\n'+'x'.repeat(140000)+'\n'+line(from+1,'warn')+'{"torn":');
 const r=await measure([p,p],from,to);assert.equal(r.files,1);assert.equal(r.recordsInWindow,3);assert.equal(r.outsideWindow,1);assert.equal(r.malformed,1);assert.equal(r.oversized,1);assert.equal(r.unterminated,1);assert.equal(r.identifierPresence.sessionId,3);assert.equal(r.levels.error,1);assert.ok(!JSON.stringify(r).includes('SECRET_'));assert.equal(r.observedRecordsPerSecond,3/86400);
});
test('baseline rejects missing files and invalid intervals',async()=>{await assert.rejects(measure([],0,1));await assert.rejects(measure(['anything'],2,1));});
