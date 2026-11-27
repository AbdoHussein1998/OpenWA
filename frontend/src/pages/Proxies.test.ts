import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type { SafeProxy } from '../types/proxy';
const id='0a941dac-a965-45e7-b318-74ae8be134f0';
const opId='0a941dac-a965-45e7-b318-74ae8be134f1';
const proxy:SafeProxy={id,name:'Test Proxy',scheme:'http',host:'example.test',port:8080,status:'DEPLOYED',assignedCount:1,capacity:5,freeCount:4,authenticationConfigured:false,secretRequired:false,lastTestAt:null,lastTestStatus:null,lastExitIp:null,lastLatencyMs:null};
let rtl:typeof import('@testing-library/react');let Proxies:typeof import('./Proxies.tsx')['Proxies'];let ProxyBadge:typeof import('../components/ProxyBadge.tsx')['ProxyBadge'];let client:QueryClient|undefined;
let registryEnabled=false;let mutationsEnabled=false;let rejectedCreate=false;
const calls:{method:string;path:string;body?:unknown}[]=[];
const json=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
before(async()=>{
  const {installJsdomGlobals}=await import('../test-helpers/jsdom.ts');await installJsdomGlobals();
  const {i18nReady}=await import('../i18n/index.ts');await i18nReady;
  rtl=await import('@testing-library/react');({Proxies}=await import('./Proxies.tsx'));({ProxyBadge}=await import('../components/ProxyBadge.tsx'));
  globalThis.fetch=async(input,init)=>{
    const path=String(input).replace(/^https?:\/\/[^/]+/,'');const method=init?.method??'GET';calls.push({method,path,body:typeof init?.body==='string'?JSON.parse(init.body):undefined});
    if(path==='/api/admin/proxies/capabilities')return json({registryEnabled,mutationsEnabled});
    if(path==='/api/admin/proxies'&&method==='GET')return json([proxy]);
    if(path==='/api/admin/proxies'&&method==='POST')return rejectedCreate?json({message:'do not show fixture-secret',code:'PROXY_CONFIGURATION_INVALID'},400):json(proxy,201);
    if(path===`/api/admin/proxies/${id}`&&method==='DELETE')return json({operationId:opId,status:'accepted',affectedCount:1},202);
    if(path===`/api/admin/proxy-operations/${opId}`)return json({id:opId,status:'PROCESSING',affectedCount:1,succeededCount:0,failedCount:0,pendingCount:1,supersededCount:0,lastErrorCode:null,sessions:[{sessionId:id,status:'PENDING',lastErrorCode:null,retirementPending:true,attempts:0}]});
    return json({message:'unstubbed'},404);
  };
});
afterEach(()=>{rtl.cleanup();client?.clear();client=undefined;calls.length=0;registryEnabled=false;mutationsEnabled=false;rejectedCreate=false;});
function render(){client=new QueryClient({defaultOptions:{queries:{retry:false,gcTime:1000}}});return rtl.render(createElement(QueryClientProvider,{client},createElement(MemoryRouter,null,createElement(Proxies))));}
test('disabled registry never fetches inventory and Add is disabled',async()=>{
  render();await rtl.screen.findByText('The proxy registry is disabled on the server.');assert.equal((rtl.screen.getByRole('button',{name:'Add proxy'}) as HTMLButtonElement).disabled,true);assert.equal(calls.some(c=>c.path==='/api/admin/proxies'),false);
});
test('registry-only mode shows inventory but prevents session-changing actions',async()=>{
  registryEnabled=true;render();await rtl.screen.findByText('Test Proxy');assert.equal((rtl.screen.getByRole('button',{name:'Delete'}) as HTMLButtonElement).disabled,true);assert.equal((rtl.screen.getByRole('button',{name:'Assign / reassign'}) as HTMLButtonElement).disabled,true);assert.equal((rtl.screen.getByRole('button',{name:'Manage capacity'}) as HTMLButtonElement).disabled,false);
});
test('202 deletion remains processing and is not optimistically removed',async()=>{
  registryEnabled=true;mutationsEnabled=true;render();await rtl.screen.findByText('Test Proxy');rtl.fireEvent.click(rtl.screen.getByRole('button',{name:'Delete'}));const dialog=await rtl.screen.findByRole('dialog');rtl.fireEvent.click(rtl.within(dialog).getByRole('button',{name:'Confirm'}));await rtl.screen.findByText('Processing');assert.ok(rtl.screen.getByText('Test Proxy'));assert.ok(rtl.screen.getByText('Runtime retirement pending'));assert.ok(calls.some(c=>c.method==='DELETE'&&c.path===`/api/admin/proxies/${id}`));
});
test('credential validation failures are redacted and clear inputs',async()=>{
  registryEnabled=true;rejectedCreate=true;render();await rtl.screen.findByText('Test Proxy');rtl.fireEvent.click(rtl.screen.getByRole('button',{name:'Add proxy'}));const dialog=await rtl.screen.findByRole('dialog');const w=rtl.within(dialog);rtl.fireEvent.change(w.getByLabelText('Name'),{target:{value:'fixture'}});rtl.fireEvent.change(w.getByLabelText('Host'),{target:{value:'example.test'}});rtl.fireEvent.change(w.getByLabelText('Authentication'),{target:{value:'replace'}});rtl.fireEvent.change(w.getByLabelText('Username'),{target:{value:'fixture'}});rtl.fireEvent.change(w.getByLabelText('Password'),{target:{value:'fixture-secret'}});rtl.fireEvent.click(w.getByRole('button',{name:'Confirm'}));await w.findByText('Request failed: PROXY_CONFIGURATION_INVALID');assert.equal((w.getByLabelText('Password') as HTMLInputElement).value,'');assert.equal(w.queryByText(/fixture-secret/),null);
});
test('badge distinguishes missing assignment from explicit direct',()=>{
  const view=rtl.render(createElement(ProxyBadge,{}));assert.ok(view.getByText('Proxy unknown'));view.rerender(createElement(ProxyBadge,{proxy:{assigned:false,source:'direct'}}));assert.ok(view.getByText('No Proxy'));view.rerender(createElement(ProxyBadge,{proxy:{assigned:true,source:'managed'}}));assert.ok(view.getByText('Proxy'));
});
