import { parseHotQuery } from './log-hot-query';
import type { ApplicationLogEntry } from './log-entry.interface';
export interface AdminLogEvent extends ApplicationLogEntry { incidentIds?: string[] }
export interface LogStatistics { from:string;to:string; countedEvents:number; truncated:boolean; byLevel:Record<string,number>; hourly:Array<{hour:string;count:number}>; }
export interface LiveBatch { cursor:number; events:AdminLogEvent[]; gap:boolean }
export const validLogId=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9_.+:-]{1,160}$/.test(v);
export function timelineFilters(raw:Record<string,unknown>, field:'sessionId'|'requestId'|'correlationId', id:string):Record<string,unknown>{
 if(!validLogId(id)|| (raw[field]!==undefined&&raw[field]!==id))throw Error('invalid_timeline_id');
 return {...raw,[field]:id};
}
export function statisticsRange(raw:Record<string,unknown>, retentionHours:number, now=Date.now(), maxWindowHours=retentionHours){
 const allowed=new Set(['range','from','to']); if(Object.keys(raw).some(k=>!allowed.has(k)))throw Error('invalid_statistics_filters');
 // Share the exact search window validation.
 return parseHotQuery(raw,retentionHours,now,maxWindowHours);
}
