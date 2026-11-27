import { createHash } from 'node:crypto';
import { parseHotQuery, type HotQuery } from './log-hot-query';
import { safeOperationalId } from './log-context';
import { incidentIdValid } from './log-incident-query';

export interface SupportExportRequest { scope:'sessionId'|'correlationId'|'incidentId'|'installationId'; value:string }
export interface SupportExportSource {
  settings:{retentionHours:number};
  search(query:HotQuery):Promise<{events:unknown[];nextCursor:string|null;coverage:{issues:string[]}}>;
  getIncident(id:string,limit:number):Promise<{incident:unknown;evidence:unknown[];evidenceTruncated:boolean;coverage:{issues:string[]}}|null>;
}
export interface SupportFile {name:string;data:Buffer}
export function parseSupportExportRequest(raw:unknown):SupportExportRequest {
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('invalid_support_scope');
  const b=raw as Record<string,unknown>,scope=b.scope as SupportExportRequest['scope'];
  if(Object.keys(b).some(k=>!['scope','value'].includes(k))||!['sessionId','correlationId','incidentId','installationId'].includes(scope))throw Error('invalid_support_scope');
  const value=safeOperationalId(b.value);
  if(!value||(scope==='incidentId'&&!incidentIdValid(value)))throw Error('invalid_support_scope');
  return {scope,value};
}
// Deliberately narrower than normal logging. No arbitrary message, stack, actor, metadata, URL or path.
const eventKeys=['eventId','timestamp','schemaVersion','sequenceNumber','processId','level','eventType','component','source','operationId','parentOperationId','correlationId','sessionId','incidentId','connectionAttemptId','engineGenerationId','browserInstanceId','browserProviderId','browserVersion','browserPid','engineType','proxyId','jobId','installationId','bootId','instanceId','status','reasonCode','elapsedMs'];
const metadataKeys=['statusCode','exitCode','signal','affectedRows','rowCountKnown','attempt','attemptsMade','attempts','delayMs','nextStatus','previousStatus','stage','stageSource','dependency','proxyScheme','launchStrategy','proxyConfigured','progressPercent','revision','pluginVersion','deliveryMode','pressure','loss','cpuPercent','rssBytes','heapUsedBytes','eventLoopP99Ms','eventLoopUtilization','heapTotalBytes','diskPressureDropped','flightRecorderReplay','diagnosticOverride','queueBytes','queueCapacityBytes','droppedEvents','writeFailures'];
const summaryKeys=['incidentId','category','severity','status','sessionId','correlationId','openedAt','lastObservedAt','resolvedAt','occurrenceCount','recoveryAttempts','observedRecoveryMs','firstEventId','lastEventId','resolution','evidenceCount','partial'];
const evidenceKeys=['eventId','sessionId','correlationId','generation','browserId','operationId','connectionAttemptId','ts','bootId','sequence','eventType','kind','category','severity','reasonCode'];
function obj(v:unknown):Record<string,unknown>{return v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};}
function pick(v:unknown,keys:string[]):Record<string,unknown>{
  const source=obj(v),out:Record<string,unknown>={};
  for(const k of keys){const x=source[k];if(x===null||typeof x==='boolean'||(typeof x==='number'&&Number.isFinite(x)))out[k]=x;
    else if(typeof x==='string'&&safeOperationalId(x))out[k]=x;
  }return out;
}
export function supportEvent(raw:unknown):Record<string,unknown>{
  const e=obj(raw),out=pick(e,eventKeys),meta=pick(e.metadata,metadataKeys),error=pick(e.error,['code','category','retryable']);
  if(Object.keys(meta).length)out.metadata=meta;if(Object.keys(error).length)out.error=error;return out;
}
const MAX_BYTES=1024*1024,MAX_PAGES=4;
const json=(value:unknown)=>Buffer.from(JSON.stringify(value,null,2)+'\n');
export async function collectSupportFiles(source:SupportExportSource,req:SupportExportRequest,now=Date.now(),resourceSample?:unknown):Promise<SupportFile[]>{
  const files:SupportFile[]=[],issues=new Set<string>();
  const addIssues=(values:string[])=>{for(const value of values)if(safeOperationalId(value))issues.add(value);};
  const raw:Record<string,unknown>={[req.scope]:req.value,limit:'64',range:'24h'};
  const first=parseHotQuery(raw,source.settings.retentionHours,now);
  let query=first,count=0,bytes=0,cursor:string|null=null,truncated=false;
  const lines:Buffer[]=[];
  if(req.scope==='incidentId'){
    const detail=await source.getIncident(req.value,100);if(!detail)throw Error('incident_not_found');
    addIssues(detail.coverage.issues);if(detail.evidenceTruncated)issues.add('incident_evidence_truncated');
    const data=json({incident:pick(detail.incident,summaryKeys),evidence:detail.evidence.map(e=>pick(e,evidenceKeys)),evidenceTruncated:detail.evidenceTruncated});
    if(data.length>MAX_BYTES/2)throw Error('support_evidence_too_large');
    files.push({name:'incident.json',data});bytes+=data.length;
    if(Date.parse(String(obj(detail.incident).openedAt))<first.from)issues.add('incident_predates_raw_hot_window');
  }
  for(let page=0;page<MAX_PAGES;page++){
    const result=await source.search(query);addIssues(result.coverage.issues);cursor=result.nextCursor;
    for(const event of result.events){const line=Buffer.from(JSON.stringify(supportEvent(event))+'\n');if(bytes+line.length>MAX_BYTES){truncated=true;break;}lines.push(line);bytes+=line.length;count++;}
    if(truncated||!cursor)break;
    query=parseHotQuery({...raw,cursor},source.settings.retentionHours,now);
  }
  if(cursor||truncated)issues.add('export_event_limit_reached');
  files.push({name:'events.ndjson',data:Buffer.concat(lines)});
  if(resourceSample)files.push({name:'resource-latest.json',data:json({note:'Latest process sample at export; not historical or causally linked to this scope.',sample:pick(resourceSample,metadataKeys)})});
  files.unshift({name:'manifest.json',data:json({schemaVersion:1,createdAt:new Date(now).toISOString(),scope:req.scope,value:req.value,from:new Date(first.from).toISOString(),to:new Date(first.to).toISOString(),eventCount:count,completeness:issues.size?'partial':'best_effort',issues:[...issues],policy:'Structured fields only; no raw message, stack, payload, profile, environment or archive files. Hot index only.',files:files.map(f=>({name:f.name,bytes:f.data.length,sha256:createHash('sha256').update(f.data).digest('hex')}))})});
  return files;
}
/** Reuse existing production ZIP dependency. Bounded, single-request export; no file is stored on server. */
export async function buildSupportZip(files:SupportFile[]):Promise<Buffer>{
  const {default:AdmZip}=await import('adm-zip');
  const zip=new AdmZip();for(const file of files)zip.addFile(file.name,file.data);return zip.toBuffer();
}
