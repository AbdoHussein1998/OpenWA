import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { ApplicationLogEntry } from './log-entry.interface';
import { safeOperationalId } from './log-context';
import { getDiagnosticLogSettings, type DiagnosticLogSettings } from './logging-settings';

export type DiagnosticScope = 'sessionId'|'browserProviderId'|'component'|'engineType'|'installationId'|'global';
export interface DiagnosticRequest {scope:DiagnosticScope; value?:string; durationMinutes:number}
export interface DiagnosticOverride extends DiagnosticRequest {id:string; expiresAt:string; createdAt:string}
const scopes:DiagnosticScope[]=['sessionId','browserProviderId','component','engineType','installationId','global'];
export function parseDiagnosticRequest(raw:unknown,settings:DiagnosticLogSettings):DiagnosticRequest {
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('invalid_diagnostic_request');
  const body=raw as Record<string,unknown>;
  if(Object.keys(body).some(k=>!['scope','value','durationMinutes'].includes(k)))throw Error('invalid_diagnostic_request');
  const scope=body.scope as DiagnosticScope;
  const durationMinutes=body.durationMinutes??(scope==='global'?Math.min(5,settings.defaultMinutes):settings.defaultMinutes);
  if(!scopes.includes(scope)||typeof durationMinutes!=='number'||!Number.isInteger(durationMinutes)||durationMinutes<1||durationMinutes>settings.maxMinutes)throw Error('invalid_diagnostic_request');
  if(scope==='global') {
    if(!settings.allowGlobal||body.value!==undefined||durationMinutes>5)throw Error('invalid_global_diagnostics');
    return {scope,durationMinutes};
  }
  const value=safeOperationalId(body.value);
  if(!value)throw Error('invalid_diagnostic_scope');
  return {scope,value,durationMinutes};
}
export class LogDiagnostics {
  private readonly active=new Map<string,{override:DiagnosticOverride; deadline:number}>();
  constructor(private readonly config= getDiagnosticLogSettings,private readonly clock=()=>performance.now(),private readonly wall=()=>Date.now()){}
  private prune():void {const now=this.clock();for(const [id,entry] of this.active)if(entry.deadline<=now)this.active.delete(id);}
  list():DiagnosticOverride[] {this.prune();return this.config().enabled?[...this.active.values()].map(x=>({...x.override})):[];}
  start(raw:unknown):DiagnosticOverride {
    const cfg=this.config();if(!cfg.enabled)throw Error('diagnostics_disabled');
    this.prune();const req=parseDiagnosticRequest(raw,cfg);
    if(this.active.size>=16||[...this.active.values()].some(x=>x.override.scope===req.scope&&x.override.value===req.value))throw Error('diagnostic_capacity_or_duplicate');
    const now=this.wall();const override={...req,id:randomUUID(),createdAt:new Date(now).toISOString(),expiresAt:new Date(now+req.durationMinutes*60000).toISOString()};
    this.active.set(override.id,{override,deadline:this.clock()+req.durationMinutes*60000});return {...override};
  }
  stop(id:string):boolean {this.prune();return this.active.delete(id);}
  hasActive():boolean {this.prune();return this.config().enabled&&this.active.size>0;}
  matches(entry:ApplicationLogEntry):boolean {
    this.prune();const cfg=this.config();if(!cfg.enabled)return false;
    for(const {override:o} of this.active.values())if(o.scope==='global'?cfg.allowGlobal:entry[o.scope]===o.value)return true;
    return false;
  }
}
export const logDiagnostics=new LogDiagnostics();
