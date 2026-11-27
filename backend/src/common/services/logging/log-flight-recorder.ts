import { performance } from 'node:perf_hooks';
import type { ApplicationLogEntry } from './log-entry.interface';
import { getDiagnosticLogSettings } from './logging-settings';
import { MAX_LOG_ENTRY_BYTES } from './log-entry-budget';

const failureEvents=new Set(['engine.browser.death_observed','engine.browser.launch_failed','engine.browser.initialize_failed','session.engine.initialize_failed','session.engine.disconnection_confirmed','engine.authentication.failed','engine.proxy.failure_reported','session.reconnect.exhausted','job.attempt.failed','webhook.http.failed']);
function scope(e:ApplicationLogEntry):string|undefined {
  if(!e.correlationId)return undefined;
  if(e.sessionId)return JSON.stringify([e.bootId,e.correlationId,'session',e.sessionId,e.engineGenerationId??'',e.browserInstanceId??'']);
  if(e.installationId)return JSON.stringify([e.bootId,e.correlationId,'install',e.installationId]);
  if(e.jobId)return JSON.stringify([e.bootId,e.correlationId,'job',e.jobId]);
  return undefined;
}
interface Buffered {scope:string; at:number; record:string; cost:number}
/** Only already-normalized events that ordinary storage filters suppressed. No raw input retained. */
export class LogFlightRecorder {
  private entries:Buffered[]=[];
  private bytes=0;
  private evicted=0;
  private replayed=0;
  constructor(private readonly config=getDiagnosticLogSettings,private readonly clock=()=>performance.now()){}
  enabled():boolean {return this.config().flightEnabled;}
  private removeFirst():void {const x=this.entries.shift();if(x){this.bytes-=x.cost;this.evicted++;}}
  private prune():void {
    const cfg=this.config(),now=this.clock();
    if(!cfg.flightEnabled){this.evicted+=this.entries.length;this.entries=[];this.bytes=0;return;}
    while(this.entries.length&&(now-this.entries[0].at>=cfg.flightWindowMs||this.bytes>cfg.flightMaxBytes))this.removeFirst();
  }
  capture(entry:ApplicationLogEntry):void {
    this.prune();if(!this.enabled())return;
    const key=scope(entry);if(!key)return;
    const record=JSON.stringify(entry),length=Buffer.byteLength(record)+1;if(length>MAX_LOG_ENTRY_BYTES)return;
    // Account for UTF-16 string storage plus conservative object/key overhead.
    const cost=record.length*2+key.length*2+256, max=this.config().flightMaxBytes;
    if(cost>max)return;
    while(this.entries.length&&(this.bytes+cost>max||this.entries.length>=4096))this.removeFirst();
    this.entries.push({scope:key,at:this.clock(),record,cost});this.bytes+=cost;
  }
  drainForFailure(entry:ApplicationLogEntry):ApplicationLogEntry[] {
    if(!failureEvents.has(entry.eventType??''))return [];
    this.prune();if(!this.enabled())return [];
    const key=scope(entry);if(!key)return [];
    const result:ApplicationLogEntry[]=[];let size=0;
    // Newest relevant evidence first, then emit in original capture order. Bound each trigger.
    for(let i=this.entries.length-1;i>=0;i--){const x=this.entries[i];if(x.scope!==key)continue;
      this.entries.splice(i,1);this.bytes-=x.cost;
      if(result.length>=64||size+x.cost>512*1024){this.evicted++;continue;}
      size+=x.cost;const prior=JSON.parse(x.record) as ApplicationLogEntry;
      result.push({...prior,metadata:{...prior.metadata,flightRecorderReplay:true}});
    }
    this.replayed+=result.length;return result.reverse();
  }
  status(){this.prune();return {enabled:this.enabled(),bufferedEvents:this.entries.length,bufferedBytes:this.bytes,evictedEvents:this.evicted,replayAttemptedEvents:this.replayed};}
}
export const logFlightRecorder=new LogFlightRecorder();
