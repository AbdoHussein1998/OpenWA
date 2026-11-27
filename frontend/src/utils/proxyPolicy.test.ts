import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proxyBadgeState, validCapacity, canMutateRoutes, terminalOperation, endpointPatch, changesRoute, netNewAssignments, proxyErrorCode, isOperation } from './proxyPolicy.ts';
import { canAccessRoute, getRoleCapabilities } from './roleAccess.ts';
import { createProxyClient } from '../services/proxyClient.ts';
import type { SafeProxy, ProxyOperation } from '../types/proxy';
const proxy: SafeProxy = {id:'p',name:'old',scheme:'http',host:'example.test',port:8080,authenticationConfigured:true,secretRequired:false,status:'DEPLOYED',capacity:5,assignedCount:2,freeCount:3,lastTestAt:null,lastTestStatus:null,lastExitIp:null,lastLatencyMs:null};
const op: ProxyOperation={id:'o',status:'PROCESSING',affectedCount:1,succeededCount:0,pendingCount:1,failedCount:0,supersededCount:0,lastErrorCode:null};
test('Admin-only proxy route and capability; scoped authorization stays server-side',()=>{
  assert.equal(canAccessRoute('admin','/admin/proxies?operation=x'),true);
  for(const role of ['operator','viewer','team_leader','agent',null] as const){assert.equal(canAccessRoute(role,'/admin/proxies'),false);assert.equal(getRoleCapabilities(role).canManageProxies,false);}
});
test('badge is persisted intent, absent or contradictory data is unknown',()=>{
  assert.equal(proxyBadgeState({assigned:true,source:'managed'}),'assigned');assert.equal(proxyBadgeState({assigned:true,source:'legacy'}),'assigned');
  assert.equal(proxyBadgeState({assigned:false,source:'direct'}),'direct');assert.equal(proxyBadgeState(undefined),'unknown');assert.equal(proxyBadgeState({assigned:true,source:'direct'}),'unknown');
});
test('capacity requires bounded positive integer and cannot fall below existing count',()=>{
  for(const v of ['','0','-1','1.5','1e3','2147483648','NaN'])assert.equal(validCapacity(v),false,v);
  assert.equal(validCapacity('3',4),false);assert.equal(validCapacity('4',4),true);assert.equal(validCapacity('2147483647'),true);
});
test('mutation admission requires both capabilities, not just registry',()=>{
  assert.equal(canMutateRoutes(undefined),false);assert.equal(canMutateRoutes({registryEnabled:true,mutationsEnabled:false}),false);assert.equal(canMutateRoutes({registryEnabled:false,mutationsEnabled:true}),false);assert.equal(canMutateRoutes({registryEnabled:true,mutationsEnabled:true}),true);
});
test('metadata-only edit never resends masked credentials; remove and replace explicit',()=>{
  const next={name:'new',scheme:proxy.scheme,host:proxy.host,port:proxy.port};
  assert.deepEqual(endpointPatch(proxy,next,'retain','ignored','ignored'),{name:'new'});assert.equal(changesRoute(endpointPatch(proxy,next,'retain','','')),false);
  assert.deepEqual(endpointPatch(proxy,next,'remove','ignored','ignored'),{name:'new',secretAction:'remove'});
  assert.deepEqual(endpointPatch(proxy,next,'replace','u','p'),{name:'new',secretAction:'replace',username:'u',password:'p'});
  assert.equal(changesRoute(endpointPatch(proxy,{...next,port:3128},'retain','','')),true);
});
test('net new slots exclude already bound sessions and repeated IDs',()=>{
  assert.equal(netNewAssignments(['a','b','b','c'],[{sessionId:'a',proxyId:'p'},{sessionId:'c',proxyId:'q'}],'p'),2);
});
test('accepted and processing operations are not complete; terminal status still distinguishes failure',()=>{
  assert.equal(isOperation(op),true);assert.equal(isOperation(proxy),false);assert.equal(terminalOperation(op),false);assert.equal(terminalOperation({...op,status:'ACCEPTED'}),false);assert.equal(terminalOperation({...op,status:'COMPLETED'}),true);assert.equal(terminalOperation({...op,status:'FAILED'}),true);
});
test('errors cannot echo credentials or arbitrary server code',()=>{
  assert.equal(proxyErrorCode({message:'password=secret',code:'password=secret',status:400}),'HTTP 400');assert.equal(proxyErrorCode({code:'PROXY_FEATURE_DISABLED',message:'secret'}),'PROXY_FEATURE_DISABLED');assert.equal(proxyErrorCode(new Error('secret')),'UNKNOWN_PROXY_ERROR');
});
test('API uses exact accumulated backend paths and preserves payload semantics',async()=>{
  const calls:{path:string;options?:RequestInit}[]=[];
  const api=createProxyClient(async<T>(path:string,options?:RequestInit)=>{calls.push({path,options});return {} as T;});
  await api.capabilities();await api.assignments();await api.list();await api.create({name:'x',scheme:'http',host:'example.test',port:80,authMethod:'none'});await api.edit('p',{secretAction:'replace',username:'u',password:'p'});await api.test('p');await api.deploy('p',3,[],'preserve','key');await api.deploy('p',4,['s'],'start','key');await api.capacity('p',5);await api.assign('p',['s'],'preserve','key');await api.assignSession('s',null,'preserve','key');await api.remove('p');await api.operation('o');await api.retry('o','s',5);
  assert.deepEqual(calls.map(c=>[c.options?.method??'GET',c.path]),[['GET','/admin/proxies/capabilities'],['GET','/admin/proxies/assignments'],['GET','/admin/proxies'],['POST','/admin/proxies'],['PATCH','/admin/proxies/p'],['POST','/admin/proxies/p/test'],['POST','/admin/proxies/p/deploy'],['POST','/admin/proxies/p/deploy'],['PATCH','/admin/proxies/p/deployment'],['POST','/admin/proxies/p/assign-sessions'],['PUT','/admin/sessions/s/proxy'],['DELETE','/admin/proxies/p'],['GET','/admin/proxy-operations/o'],['POST','/admin/proxy-operations/o/sessions/s/retry/5']]);
  assert.equal(calls[4].options?.headers,undefined);assert.equal(calls[6].options?.headers,undefined);assert.deepEqual(calls[7].options?.headers,{'Idempotency-Key':'key'});assert.deepEqual(JSON.parse(String(calls[10].options?.body)),{proxyId:null,startPolicy:'preserve'});assert.deepEqual(JSON.parse(String(calls[6].options?.body)),{capacity:3,existingSessionIds:[],startPolicy:'preserve'});
});
