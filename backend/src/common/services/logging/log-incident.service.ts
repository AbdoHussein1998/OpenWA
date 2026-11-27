import { classifyIncidentEvent, incidentHash, type IncidentEvidence, type IncidentCategory, type IncidentStatus } from './log-incident-classifier';
import { INCIDENT_SCHEMA } from './log-incident.schema';
import type { IncidentQuery } from './log-incident-query';
import type { HotDatabase } from './log-hot-storage';
import type { IncidentLogSettings } from './logging-settings';

type SqlValue=string|number|null;
export interface Summary {incidentId:string; category:IncidentCategory; categories:IncidentCategory[]; severity:IncidentEvidence['severity']; status:IncidentStatus; sessionId?:string; correlationId?:string; subject:string; openedAt:string; lastObservedAt:string; resolvedAt?:string; observedReason:string; confirmedCause:null; suspectedCause:null; occurrenceCount:number; recoveryAttempts:number; observedRecoveryMs?:number; firstEventId:string; lastEventId:string; resolution?:string; evidenceCount:number; partial:boolean}
interface Episode {summary:Summary; evidence:IncidentEvidence[]; attempts:Set<string>; generations:Set<string>; latestFailureGeneration?:string; started:number; last:number}
const rank=['fatal','error','warn','info'];
const priority:IncidentCategory[]=['PROXY_FAILURE','PROFILE_LOCK_CONFLICT','AUTHENTICATION_FAILURE','BROWSER_RUNTIME_FAILURE','BROWSER_LAUNCH_FAILURE','ENGINE_INITIALIZATION_FAILURE','SESSION_DISCONNECTION','RECONNECT_EXHAUSTED'];
const iso=(n:number)=>new Date(n).toISOString();

/** Deterministic replay within a bounded explicit scope, in event-time/boot/sequence order. */
export function buildIncidentEpisodes(evidence:IncidentEvidence[],partial=false):Episode[] {
  const episodes:Episode[]=[];let current:Episode|undefined;
  const retired=new Set<string>();const prelude:IncidentEvidence[]=[];
  let webhookAccepted=false;
  for(const e of evidence){
    if(e.eventType==='webhook.http.succeeded')webhookAccepted=true;
    if(e.eventType==='webhook.delivery.exhausted'&&webhookAccepted)continue;
    if(e.generation&&retired.has(e.generation))continue;
    if(!current){
      if(e.kind==='support'){if(e.eventType==='engine.browser.process_exited')prelude.push(e);continue;}
      if((e.kind!=='failure'&&e.kind!=='terminal')||!e.category)continue;
      const incidentId='inc-'+incidentHash([e.scope,e.eventId]);
      current={summary:{incidentId,category:e.category,categories:[],severity:e.severity,status:'open',sessionId:e.sessionId,correlationId:e.correlationId,subject:e.subject,openedAt:iso(e.ts),lastObservedAt:iso(e.ts),observedReason:e.reasonCode??e.eventType,confirmedCause:null,suspectedCause:null,occurrenceCount:0,recoveryAttempts:0,firstEventId:e.eventId,lastEventId:e.eventId,evidenceCount:0,partial},evidence:[],attempts:new Set(),generations:new Set(),started:e.ts,last:e.ts};
      if(e.browserId)current.evidence.push(...prelude.filter(p=>p.browserId===e.browserId&&p.generation===e.generation&&e.ts-p.ts<=30000));
      prelude.length=0;episodes.push(current);
    }
    const s=current.summary;
    // A READY from an earlier failed generation is not recovery of a later failed generation.
    if(e.kind==='recovery'&&e.generation&&current.latestFailureGeneration&&e.generation!==current.latestFailureGeneration&&current.generations.has(e.generation))continue;
    current.evidence.push(e);current.last=e.ts;s.lastObservedAt=iso(e.ts);s.lastEventId=e.eventId;
    if(rank.indexOf(e.severity)<rank.indexOf(s.severity))s.severity=e.severity;
    if(e.kind==='failure'||e.kind==='terminal'){
      s.occurrenceCount++;if(e.category&&!s.categories.includes(e.category))s.categories.push(e.category);
      if(e.category&&priority.includes(e.category)&&priority.indexOf(e.category)<priority.indexOf(s.category))s.category=e.category;
      if(e.generation){current.generations.add(e.generation);current.latestFailureGeneration=e.generation;}
      if(e.kind==='terminal')s.status='unresolved';
      else if(s.status!=='recovering'&&s.status!=='unresolved')s.status='open';
    }else if(e.kind==='attempt'){
      // Installation stages are progress, not independent retry attempts.
      if(e.eventType==='session.reconnect.attempt_started')current.attempts.add(e.operationId??e.eventId);
      s.recoveryAttempts=current.attempts.size;s.status='recovering';
    }else if(e.kind==='recovery'){
      // A positive recovery observation is retained even if later evidence was capped.
      s.status='resolved';s.resolvedAt=iso(e.ts);s.observedRecoveryMs=Math.max(0,e.ts-current.started);s.resolution=e.eventType;
      for(const g of current.generations)if(g!==e.generation)retired.add(g);
      current=undefined;
    }
  }
  for(const episode of episodes)episode.summary.evidenceCount=episode.evidence.length;
  return episodes;
}

/** Derived projection in the existing hot worker. No business callbacks, no logger recursion. */
export class LogIncidentService {
  constructor(private readonly db:HotDatabase,readonly settings:IncidentLogSettings){db.exec(INCIDENT_SCHEMA);}
  private tx<T>(fn:()=>T):T{this.db.exec('BEGIN IMMEDIATE');try{const r=fn();this.db.exec('COMMIT');return r;}catch(e){try{this.db.exec('ROLLBACK');}catch{}throw e;}}
  private state(){return this.db.prepare('SELECT cursor,lost_rows FROM log_incident_projection WHERE id=1').get() as {cursor:number;lost_rows:number};}
  project(){
    if(!this.settings.enabled)return;
    this.tx(()=>{
      const state=this.state();const rows=this.db.prepare('SELECT row_id,ts,record FROM log_events WHERE row_id>? ORDER BY row_id LIMIT 512').all(state.cursor) as {row_id:number;ts:number;record:string}[];
      const dirty=new Set<string>();
      for(const row of rows){
        const events=classifyIncidentEvent(JSON.parse(row.record),row.ts);
        for(const e of events){
          const scope=this.db.prepare('SELECT evidence_count,overflow,last_ts FROM log_incident_scopes WHERE scope=?').get(e.scope) as {evidence_count:number;overflow:number;last_ts:number}|undefined;
          if(scope&&scope.evidence_count>=this.settings.maxScopeEvidence){this.db.prepare('UPDATE log_incident_scopes SET overflow=1,last_ts=max(last_ts,?) WHERE scope=?').run(e.ts,e.scope);if(!scope.overflow)dirty.add(e.scope);continue;}
          if(this.db.prepare('SELECT 1 FROM log_incident_evidence WHERE scope=? AND event_id=?').get(e.scope,e.eventId))continue;
          this.db.prepare('INSERT INTO log_incident_evidence VALUES(?,?,?,?,?,?)').run(e.scope,e.eventId,e.ts,e.bootId,e.sequence,JSON.stringify(e));
          this.db.prepare('INSERT INTO log_incident_scopes(scope,last_ts,evidence_count) VALUES(?,?,1) ON CONFLICT(scope) DO UPDATE SET last_ts=max(last_ts,excluded.last_ts),evidence_count=evidence_count+1').run(e.scope,e.ts);dirty.add(e.scope);
        }
      }
      for(const scope of dirty)this.rebuild(scope);
      if(rows.length)this.db.prepare('UPDATE log_incident_projection SET cursor=? WHERE id=1').run(rows[rows.length-1].row_id);
    });
  }
  private rebuild(scope:string){
    const row=this.db.prepare('SELECT overflow FROM log_incident_scopes WHERE scope=?').get(scope) as {overflow:number};
    const evidence=(this.db.prepare('SELECT evidence FROM log_incident_evidence WHERE scope=? ORDER BY ts,boot_id,seq,event_id').all(scope) as {evidence:string}[]).map(r=>JSON.parse(r.evidence) as IncidentEvidence);
    // Replace projection atomically. Earlier backfilled opening evidence may change an episode ID.
    this.db.prepare('DELETE FROM log_incident_links WHERE scope=?').run(scope);this.db.prepare('DELETE FROM log_incidents WHERE scope=?').run(scope);
    for(const ep of buildIncidentEpisodes(evidence,!!row.overflow)){
      const s=ep.summary;this.db.prepare('INSERT INTO log_incidents VALUES(?,?,?,?,?,?,?,?)').run(s.incidentId,scope,ep.started,ep.last,s.status,s.category,s.sessionId??null,JSON.stringify(s));
      const insert=this.db.prepare('INSERT OR IGNORE INTO log_incident_links VALUES(?,?,?,?)');for(const e of ep.evidence)insert.run(scope,s.incidentId,e.eventId,e.ts);
    }
  }
  /** Called inside the hot retention transaction, before rows are physically deleted. */
  notePrunedRows(cutoff:number){if(!this.settings.enabled)return;const state=this.state();const lost=this.db.prepare('SELECT count(*) n FROM (SELECT row_id FROM log_events WHERE ts<? ORDER BY row_id LIMIT 5000) WHERE row_id>?').get(cutoff,state.cursor) as {n:number};if(lost.n)this.db.prepare('UPDATE log_incident_projection SET lost_rows=lost_rows+? WHERE id=1').run(lost.n);}
  prune(now=Date.now()){
    const cutoff=now-this.settings.retentionDays*86400000;
    this.tx(()=>{const scopes=this.db.prepare('SELECT scope FROM log_incident_scopes WHERE last_ts<? LIMIT 16').all(cutoff) as {scope:string}[];
      for(const {scope} of scopes){this.db.prepare('DELETE FROM log_incident_links WHERE scope=?').run(scope);this.db.prepare('DELETE FROM log_incidents WHERE scope=?').run(scope);this.db.prepare('DELETE FROM log_incident_evidence WHERE scope=?').run(scope);this.db.prepare('DELETE FROM log_incident_scopes WHERE scope=?').run(scope);}
    });
  }
  status(){const state=this.state();const latest=(this.db.prepare('SELECT coalesce(max(row_id),0) n FROM log_events').get() as {n:number}).n;const overflow=(this.db.prepare('SELECT count(*) n FROM log_incident_scopes WHERE overflow=1').get() as {n:number}).n;return {enabled:this.settings.enabled,cursor:state.cursor,latestRowId:latest,projectionPending:latest>state.cursor,lostRows:state.lost_rows,overflowScopes:overflow,retentionDays:this.settings.retentionDays};}
  list(q:IncidentQuery,now=Date.now()){
    const args:SqlValue[]=[now-this.settings.retentionDays*86400000],where=['last_ts>=?'];
    for(const [column,value] of [['status',q.status],['category',q.category],['session_id',q.sessionId]] as const)if(value){where.push(column+'=?');args.push(value);}
    if(q.cursor){where.push('(opened_ts,incident_id)<(?,?)');args.push(...q.cursor);}
    const rows=this.db.prepare(`SELECT summary,opened_ts,incident_id FROM log_incidents WHERE ${where.join(' AND ')} ORDER BY opened_ts DESC,incident_id DESC LIMIT ?`).all(...args,q.limit+1) as {summary:string;opened_ts:number;incident_id:string}[];
    const selected=rows.slice(0,q.limit),last=selected[selected.length-1];return {incidents:selected.map(r=>JSON.parse(r.summary) as Summary),nextCursor:rows.length>q.limit&&last?Buffer.from(JSON.stringify([last.opened_ts,last.incident_id])).toString('base64url'):null};
  }
  detail(id:string,limit:number,now=Date.now()){
    const row=this.db.prepare('SELECT summary,scope FROM log_incidents WHERE incident_id=? AND last_ts>=?').get(id,now-this.settings.retentionDays*86400000) as {summary:string;scope:string}|undefined;if(!row)return null;
    const events=this.db.prepare('SELECT e.evidence FROM log_incident_links l JOIN log_incident_evidence e ON e.scope=l.scope AND e.event_id=l.event_id WHERE l.incident_id=? ORDER BY e.ts,e.boot_id,e.seq,e.event_id LIMIT ?').all(id,limit+1) as {evidence:string}[];
    return {incident:JSON.parse(row.summary) as Summary,evidence:events.slice(0,limit).map(r=>{const {scope,...e}=JSON.parse(r.evidence) as IncidentEvidence;return e;}),evidenceTruncated:events.length>limit};
  }
}
