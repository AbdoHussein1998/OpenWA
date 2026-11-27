import { INCIDENT_CATEGORIES, INCIDENT_STATUSES, type IncidentCategory, type IncidentStatus } from './log-incident-classifier';
export interface IncidentQuery { limit:number; status?:IncidentStatus; category?:IncidentCategory; sessionId?:string; cursor?:[number,string] }
export function incidentIdValid(v:unknown):v is string { return typeof v==='string'&&/^inc-[a-f0-9]{64}$/.test(v); }
export function incidentLimit(v:unknown, fallback=50):number { if(v===undefined)return fallback; if(typeof v!=='string'||!/^\d{1,3}$/.test(v)||Number(v)<1||Number(v)>100)throw Error('invalid_incident_limit');return Number(v); }
export function parseIncidentQuery(raw:Record<string,unknown>):IncidentQuery {
  const result:IncidentQuery={limit:incidentLimit(raw.limit)};
  if(raw.status!==undefined){if(!INCIDENT_STATUSES.includes(raw.status as IncidentStatus))throw Error('invalid_incident_status');result.status=raw.status as IncidentStatus;}
  if(raw.category!==undefined){if(!INCIDENT_CATEGORIES.includes(raw.category as IncidentCategory))throw Error('invalid_incident_category');result.category=raw.category as IncidentCategory;}
  if(raw.sessionId!==undefined){if(typeof raw.sessionId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.:+@-]{0,127}$/.test(raw.sessionId))throw Error('invalid_session_id');result.sessionId=raw.sessionId;}
  if(raw.cursor!==undefined){if(typeof raw.cursor!=='string'||! /^[A-Za-z0-9_-]{1,256}$/.test(raw.cursor))throw Error('invalid_incident_cursor');const p:unknown=JSON.parse(Buffer.from(raw.cursor,'base64url').toString());if(!Array.isArray(p)||p.length!==2||!Number.isSafeInteger(p[0])||!incidentIdValid(p[1]))throw Error('invalid_incident_cursor');result.cursor=[p[0],p[1]];}
  return result;
}
