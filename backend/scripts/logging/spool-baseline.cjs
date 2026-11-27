'use strict';
// Offline aggregate-only measurement of immutable NDJSON snapshots. Never emits raw log contents.
const fs=require('node:fs');
const fsp=require('node:fs/promises');
const path=require('node:path');
const LEVELS=['fatal','error','warn','info','debug','verbose','trace'];
const IDS=['requestId','sessionId','correlationId','incidentId','connectionAttemptId','engineGenerationId'];
const MAX_LINE=64*1024;
async function measure(paths,from,to) {
  if(!Number.isFinite(from)||!Number.isFinite(to)||to<=from||!paths.length) throw new Error('Supply snapshot files and a valid observation interval');
  const report={from:new Date(from).toISOString(),to:new Date(to).toISOString(),files:0,scannedBytes:0,recordsInWindow:0,recordBytesInWindow:0,malformed:0,oversized:0,unterminated:0,outsideWindow:0,levels:Object.fromEntries([...LEVELS,'other'].map(k=>[k,0])),identifierPresence:Object.fromEntries(IDS.map(k=>[k,0])),earliestEvent:null,latestEvent:null,maxRecordBytes:0};
  let min=Infinity,max=-Infinity;
  function consume(buf) {
    let e; try {e=JSON.parse(buf.toString('utf8'));} catch {report.malformed++;return;}
    if(!e||typeof e!=='object'||Array.isArray(e)||typeof e.timestamp!=='string'||!Number.isFinite(Date.parse(e.timestamp))) {report.malformed++;return;}
    const t=Date.parse(e.timestamp);
    if(t<from||t>=to){report.outsideWindow++;return;}
    const bytes=buf.length+1;report.recordsInWindow++;report.recordBytesInWindow+=bytes;report.maxRecordBytes=Math.max(report.maxRecordBytes,bytes);
    report.levels[LEVELS.includes(e.level)?e.level:'other']++;
    for(const k of IDS) if(typeof e[k]==='string'&&e[k].length)report.identifierPresence[k]++;
    min=Math.min(min,t);max=Math.max(max,t);
  }
  const seen=new Set();
  for(const file of paths) {
    const real=await fsp.realpath(file);if(seen.has(real))continue;seen.add(real);
    const before=await fsp.stat(real);if(!before.isFile())throw new Error('Input must be a regular file');
    let pending=Buffer.alloc(0),discard=false;
    for await(const chunk of fs.createReadStream(real,{highWaterMark:64*1024})) {
      report.scannedBytes+=chunk.length;
      let start=0;
      while(start<chunk.length) {
        const end=chunk.indexOf(10,start),part=chunk.subarray(start,end<0?chunk.length:end);
        if(!discard) {
          if(pending.length+part.length>MAX_LINE){report.oversized++;discard=true;pending=Buffer.alloc(0);}
          else pending=Buffer.concat([pending,part]);
        }
        if(end<0)break;
        if(!discard)consume(pending);
        pending=Buffer.alloc(0);discard=false;start=end+1;
      }
    }
    if(pending.length||discard)report.unterminated++;
    const after=await fsp.stat(real);if(before.size!==after.size||before.mtimeMs!==after.mtimeMs)throw new Error('Snapshot changed during measurement; use immutable copies');
    report.files++;
  }
  report.earliestEvent=Number.isFinite(min)?new Date(min).toISOString():null;
  report.latestEvent=Number.isFinite(max)?new Date(max).toISOString():null;
  report.observedRecordsPerSecond=report.recordsInWindow/((to-from)/1000);
  report.meanRecordBytes=report.recordsInWindow?report.recordBytesInWindow/report.recordsInWindow:null;
  report.coverage='Observed records only; missing, dropped, archived or unsupplied records are not inferred. Rates use the requested observation interval.';
  return report;
}
async function main(){const [from,to,...paths]=process.argv.slice(2);if(!from?.endsWith('Z')||!to?.endsWith('Z'))throw new Error('Usage: node spool-baseline.cjs <from UTC ISO Z> <to UTC ISO Z> <snapshot.ndjson> [...]'); const report=await measure(paths.map(p=>path.resolve(p)),Date.parse(from),Date.parse(to));console.log(JSON.stringify(report,null,2));}
if(require.main===module)main().catch(()=>{console.error('Baseline failed: check UTC interval, readable immutable NDJSON snapshots and file arguments.');process.exitCode=1;});
module.exports={measure};
