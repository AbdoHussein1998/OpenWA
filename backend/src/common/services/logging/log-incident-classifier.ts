import { createHash } from 'node:crypto';

export const INCIDENT_CATEGORIES = ['SESSION_DISCONNECTION','BROWSER_RUNTIME_FAILURE','BROWSER_LAUNCH_FAILURE','PROFILE_LOCK_CONFLICT','AUTHENTICATION_FAILURE','ENGINE_INITIALIZATION_FAILURE','PROXY_FAILURE','RECONNECT_EXHAUSTED','PLUGIN_INSTALLATION_FAILURE','DATABASE_UNAVAILABLE','REDIS_UNAVAILABLE','WEBHOOK_DELIVERY_FAILURE','LOGGING_DEGRADED','RESOURCE_PRESSURE'] as const;
export type IncidentCategory = typeof INCIDENT_CATEGORIES[number];
export const INCIDENT_STATUSES = ['open','recovering','unresolved','resolved'] as const;
export type IncidentStatus = typeof INCIDENT_STATUSES[number];
export type EvidenceKind = 'failure'|'attempt'|'terminal'|'recovery'|'support';
export interface IncidentEvidence {
  eventId:string; scope:string; sessionId?:string; correlationId?:string; generation?:string; browserId?:string; operationId?:string; connectionAttemptId?:string;
  ts:number; bootId:string; sequence:number; eventType:string; kind:EvidenceKind; category?:IncidentCategory;
  severity:'warn'|'error'|'fatal'|'info'; reasonCode?:string; subject:string;
}
const token = (v:unknown):string|undefined => typeof v==='string' && /^[A-Za-z0-9][A-Za-z0-9_.:+@-]{0,127}$/.test(v) ? v : undefined;
const code = (v:unknown):string|undefined => typeof v==='string' && /^[A-Z][A-Z0-9_]{1,79}$/.test(v) ? v : undefined;
export const incidentHash = (parts:string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const deps = new Set(['mainDatabase','dataDatabase','redis-cache','redis-throttler','redis-websocket-pub','redis-websocket-sub']);

/** Explicit structured evidence only. No error-message heuristics or time-only grouping. */
export function classifyIncidentEvent(e:Record<string,unknown>, ts:number):IncidentEvidence[] {
  const eventId=token(e.eventId), eventType=token(e.eventType), bootId=token(e.bootId), instance=token(e.instanceId);
  if (!eventId || !eventType || !bootId || !instance || !Number.isSafeInteger(ts)) return [];
  const m=e.metadata && typeof e.metadata==='object' && !Array.isArray(e.metadata) ? e.metadata as Record<string,unknown> : {};
  const sessionId=token(e.sessionId), correlationId=token(e.correlationId), generation=token(e.engineGenerationId), browserId=token(e.browserInstanceId);
  const severity=e.level==='fatal'||e.level==='error'||e.level==='warn'?e.level:'info';
  const base={eventId,ts,bootId,sequence:typeof e.sequenceNumber==='number'&&Number.isSafeInteger(e.sequenceNumber)&&e.sequenceNumber>=0?e.sequenceNumber:0,eventType,sessionId,correlationId,generation,browserId,operationId:token(e.operationId),connectionAttemptId:token(e.connectionAttemptId),severity,reasonCode:code(e.reasonCode)} as const;
  const make=(parts:string[],subject:string,kind:EvidenceKind,category?:IncidentCategory):IncidentEvidence=>({...base,scope:incidentHash(parts),subject,kind,category});
  if (eventType==='infra.dependency.state_changed' && typeof m.dependency==='string' && deps.has(m.dependency)) {
    const kind=m.nextStatus==='down'?'failure':m.nextStatus==='up'?'recovery':m.nextStatus==='error_observed'?'support':undefined;
    return kind?[make(['dependency',instance,bootId,m.dependency],m.dependency,kind,m.dependency.startsWith('redis')?'REDIS_UNAVAILABLE':'DATABASE_UNAVAILABLE')]:[];
  }
  if (eventType==='infra.resource.pressure_changed') {
    const out:IncidentEvidence[]=[];
    if(m.pressure===true||m.pressure===false) out.push(make(['pressure',instance,bootId],'backend-resource',m.pressure?'failure':'recovery','RESOURCE_PRESSURE'));
    if(m.loss===true) out.push(make(['logging-loss',instance,bootId],'logging-writer','failure','LOGGING_DEGRADED'));
    return out;
  }
  if (eventType==='browser.install.state_changed') {
    const id=token(e.installationId); if(!id)return [];
    const kind=m.nextStatus==='failed'||m.nextStatus==='recovery-required'?'terminal':m.nextStatus==='complete'?'recovery':m.nextStatus==='cancelled'?undefined:'attempt';
    return kind?[make(['install',id],id,kind,'PLUGIN_INSTALLATION_FAILURE')]:[];
  }
  if (eventType==='webhook.delivery.exhausted'||eventType==='webhook.http.succeeded'||eventType==='webhook.http.failed') {
    const delivery=token(m.deliveryId), webhook=token(m.webhookId);
    if(!sessionId||!delivery||!webhook)return [];
    return [make(['webhook',sessionId,webhook,delivery],delivery,eventType==='webhook.delivery.exhausted'?'terminal':eventType==='webhook.http.succeeded'?'recovery':'support','WEBHOOK_DELIVERY_FAILURE')];
  }
  if(!sessionId||!correlationId||!generation)return [];
  const scope=['session',instance,bootId,sessionId,correlationId];
  const session=(kind:EvidenceKind,category?:IncidentCategory)=>[make(scope,sessionId,kind,category)];
  switch(eventType) {
    case 'session.engine.disconnection_confirmed': return session('failure','SESSION_DISCONNECTION');
    case 'engine.browser.death_observed': return session('failure','BROWSER_RUNTIME_FAILURE');
    case 'engine.browser.launch_failed': return session('failure','BROWSER_LAUNCH_FAILURE');
    case 'engine.browser.lease_rejected': return e.reasonCode==='PROFILE_LOCKED'?session('failure','PROFILE_LOCK_CONFLICT'):session('failure','BROWSER_LAUNCH_FAILURE');
    case 'engine.browser.initialize_failed': return session('failure','ENGINE_INITIALIZATION_FAILURE');
    case 'session.engine.initialize_failed': return session('failure',e.reasonCode==='ENGINE_AUTH_TIMEOUT'?'AUTHENTICATION_FAILURE':'ENGINE_INITIALIZATION_FAILURE');
    case 'engine.authentication.failed': return session('failure','AUTHENTICATION_FAILURE');
    case 'engine.proxy.failure_reported': return session('failure','PROXY_FAILURE');
    case 'session.reconnect.exhausted': return session('terminal','RECONNECT_EXHAUSTED');
    case 'session.reconnect.attempt_started': return session('attempt');
    case 'session.reconnect.attempt_failed': return session('failure','SESSION_DISCONNECTION');
    case 'session.engine.ready': return session('recovery');
    case 'engine.browser.process_exited': case 'session.reconnect.scheduled': case 'session.reconnect.skipped': case 'session.reconnect.ready_observed': return session('support');
    default:return [];
  }
}
