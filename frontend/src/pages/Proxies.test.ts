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
let offlineAssignmentEnabled=false;
let allowUnverifiedLocal=false;
let rateLimited=false;
let workflow: SafeProxy[] | undefined;
let retryEnabled = false;
let failedOperation=false;
let holdOperation=false;
let operationSignal: AbortSignal | null = null;
const calls:{method:string;path:string;body?:unknown}[]=[];
const json=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
before(async()=>{
  const {installJsdomGlobals}=await import('../test-helpers/jsdom.ts');await installJsdomGlobals();
  const {i18nReady}=await import('../i18n/index.ts');await i18nReady;
  rtl=await import('@testing-library/react');({Proxies}=await import('./Proxies.tsx'));({ProxyBadge}=await import('../components/ProxyBadge.tsx'));
  globalThis.fetch=async(input,init)=>{
    const path=String(input).replace(/^https?:\/\/[^/]+/,'');const method=init?.method??'GET';calls.push({method,path,body:typeof init?.body==='string'?JSON.parse(init.body):undefined});
    if(path==='/api/admin/proxies/capabilities')return json({registryEnabled,mutationsEnabled,retryEnabled,offlineAssignmentEnabled,allowUnverifiedLocal});
    if(workflow){
      if(path==='/api/admin/proxies'&&method==='GET')return json(workflow);
      if(path==='/api/admin/proxies'&&method==='POST'){
        workflow.push({...proxy,assignedCount:0,capacity:null,status:'SAVED',testCurrent:false});
        return json(workflow[0],201);
      }
      if(path.endsWith('/test')){
        if(rateLimited)return json({code:'PROXY_TEST_RATE_LIMITED',retryAfterSeconds:10},429);
        Object.assign(workflow[0]!,{testCurrent:true,lastTestStatus:'SUCCEEDED',engineEligibility:'verified'});
        return json({ok:true,ip:'1.1.1.1',latencyMs:20});
      }
      if(path.endsWith('/deploy')){
        Object.assign(workflow[0]!,{capacity:1,status:'DEPLOYED',freeCount:1});
        return json(workflow[0]);
      }
      if(path==='/api/sessions')return json([{id,name:'Workflow session',status:'disconnected'}]);
      if(path.endsWith('/assignments'))return json([]);
      if(path.endsWith('/assign-sessions'))return json({id:opId,status:'ACCEPTED',pendingCount:1},202);
    }
    if(path==='/api/admin/proxies'&&method==='GET')return json([proxy]);
    if(path==='/api/admin/proxies'&&method==='POST')return rejectedCreate?json({message:'do not show fixture-secret',code:'PROXY_CONFIGURATION_INVALID'},400):json(proxy,201);
    if(path===`/api/admin/proxies/${id}`&&method==='DELETE')return json({operationId:opId,status:'accepted',affectedCount:1},202);
    if(path===`/api/admin/proxy-operations/${opId}`){
      operationSignal=init?.signal??null;
      if(holdOperation)return new Promise<Response>((_,reject)=>{
        operationSignal?.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true});
      });
      return json({id:opId,status:failedOperation?'FAILED':'PROCESSING',affectedCount:1,succeededCount:0,
        failedCount:failedOperation?1:0,pendingCount:failedOperation?0:1,supersededCount:0,lastErrorCode:null,
        sessions:[{sessionId:id,status:failedOperation?'FAILED':'PENDING',lastErrorCode:null,retirementPending:true,attempts:0}]});
    }
    return json({message:'unstubbed'},404);
  };
});
afterEach(()=>{
  offlineAssignmentEnabled=false;allowUnverifiedLocal=false;rateLimited=false;workflow=undefined;retryEnabled=false;
  rtl.cleanup();client?.clear();client=undefined;calls.length=0;
  registryEnabled=false;mutationsEnabled=false;rejectedCreate=false;failedOperation=false;holdOperation=false;operationSignal=null;
});
function render(location='/admin/proxies'){
  client=new QueryClient({defaultOptions:{queries:{retry:false,gcTime:1000}}});
  return rtl.render(createElement(QueryClientProvider,{client},createElement(MemoryRouter,{initialEntries:[location]},createElement(Proxies))));
}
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
test('registry-only views can inspect failed operations without retrying them', async()=>{
  registryEnabled=true;failedOperation=true;render(`/admin/proxies?operation=${opId}`);
  const retry=await rtl.screen.findByRole('button',{name:'Retry'});
  assert.equal((retry as HTMLButtonElement).disabled,true);
  rtl.fireEvent.click(retry);
  assert.equal(calls.some(call=>call.method==='POST'&&call.path.includes('/retry/')),false);
});
test('leaving operation tracking aborts its pending read', async()=>{
  registryEnabled=true;holdOperation=true;
  const view=render(`/admin/proxies?operation=${opId}`);
  await rtl.waitFor(()=>assert.ok(operationSignal));
  const signal=operationSignal;
  view.unmount();
  await rtl.waitFor(()=>assert.equal(signal?.aborted,true));
});

test('Add, Test, Deploy, Assign from a session and Track',async()=>{
  workflow=[];registryEnabled=true;mutationsEnabled=true;
  render('/admin/proxies?session='+id);
  const button = (name:string) => rtl.screen.getByRole('button',{name}) as HTMLButtonElement;
  const click = async (name:string) => {
    await rtl.waitFor(()=>assert.equal(button(name).disabled,false));
    rtl.fireEvent.click(button(name));
  };
  await click('Add proxy');
  const dialog=rtl.within(await rtl.screen.findByRole('dialog'));
  rtl.fireEvent.change(dialog.getByLabelText('Name'),{target:{value:'Test Proxy'}});
  rtl.fireEvent.change(dialog.getByLabelText('Host'),{target:{value:'example.test'}});
  await click('Confirm');
  await rtl.screen.findByText('Test Proxy');
  assert.equal(button('Deploy').disabled,true);
  await click('Test');
  await click('Deploy');
  await click('Confirm');
  await click('Assign / reassign');
  const selected=await rtl.screen.findByRole('checkbox',{name:/Workflow session/});
  assert.equal((selected as HTMLInputElement).checked,true);
  await click('Confirm');
  await rtl.screen.findByText('Processing');
  const assign=calls.find(call=>call.path.endsWith('/assign-sessions'));
  assert.deepEqual(assign?.body,{sessionIds:[id],startPolicy:'preserve'});
  assert.ok(calls.some(call=>call.path.endsWith('/proxy-operations/'+opId)));
});

test('Retry follows its own registry capability',async()=>{
  registryEnabled=true;failedOperation=true;retryEnabled=true;
  render('/admin/proxies?operation='+opId);
  const retry=await rtl.screen.findByRole('button',{name:'Retry'});
  assert.equal((retry as HTMLButtonElement).disabled,false);
});

test('registry admins can remove an unused proxy without enabling assignment',async()=>{
  registryEnabled=true;workflow=[{...proxy,assignedCount:0}];
  render();
  rtl.fireEvent.click(await rtl.screen.findByRole('button',{name:'Delete'}));
  rtl.fireEvent.click(await rtl.screen.findByRole('button',{name:'Confirm'}));
  await rtl.screen.findByText('Processing');
});

test('Older HTTP-only results require server confirmation of reachability',async()=>{
  registryEnabled=true;
  workflow=[{...proxy,status:'SAVED',assignedCount:0,testCurrent:false,lastTestStatus:'HTTP_ONLY'}];
  render();
  await rtl.screen.findByText(/HTTP responded/);
  assert.equal((rtl.screen.getByRole('button',{name:'Deploy'}) as HTMLButtonElement).disabled,true);
  rtl.fireEvent.click(rtl.screen.getByRole('button',{name:'Add proxy'}));
  const dialog=rtl.within(await rtl.screen.findByRole('dialog'));
  const scheme=dialog.getByRole('option',{name:'HTTP'}).parentElement as HTMLSelectElement;
  assert.deepEqual([...scheme.options].map(option=>option.value),['http','https','socks4','socks5']);
  rtl.fireEvent.change(scheme,{target:{value:'socks4'}});
  assert.equal((dialog.getByLabelText('Authentication') as HTMLSelectElement).options.length,1);
});

test('Offline assignment saves the selected session without starting the engine',async()=>{
  registryEnabled=true;
  offlineAssignmentEnabled=true;
  workflow=[{...proxy,assignedCount:0,lastTestStatus:'SUCCEEDED',testCurrent:true}];
  render('/admin/proxies?session='+id);
  await rtl.screen.findByText('Test Proxy');
  assert.ok(rtl.screen.getByRole('table').querySelector('.proxy-pill.pass'));
  rtl.fireEvent.click(rtl.screen.getByRole('button',{name:'Assign / reassign'}));
  const selected=await rtl.screen.findByRole('checkbox',{name:/Workflow session/});
  assert.equal((selected as HTMLInputElement).checked,true);
  const confirm=rtl.screen.getByRole('button',{name:'Confirm'}) as HTMLButtonElement;
  await rtl.waitFor(()=>assert.equal(confirm.disabled,false));
  rtl.fireEvent.click(confirm);
  await rtl.waitFor(()=>assert.deepEqual(calls.find(c=>c.path.endsWith('/assign-sessions'))?.body,
    {sessionIds:[id],startPolicy:'preserve'}));
});

test('A rate limit shows the server countdown on Test',async()=>{
  registryEnabled=true;
  rateLimited=true;
  workflow=[{...proxy,assignedCount:0}];
  render();
  rtl.fireEvent.click(await rtl.screen.findByRole('button',{name:'Test'}));
  const retry=await rtl.screen.findByRole('button',{name:/Retry in (10|9)s/});
  assert.equal((retry as HTMLButtonElement).disabled,true);
  assert.equal(rtl.screen.queryByText(/PROXY_TEST_RATE_LIMITED/),null);
});

test('Inventory distinguishes saved probe outcomes and shows only known stages',async()=>{
  registryEnabled=true;
  const cases=[
    ['RESTRICTED','Restricted'],['EGRESS_DENIED','Restricted'],['CERTIFICATE','Certificate error'],
    ['OFFLINE','Offline'],['CONNECT_TIMEOUT','Connection timeout'],['TUNNEL_TIMEOUT','Tunnel timeout'],
    ['AUTH','Authentication required'],['CONFIG','Invalid configuration'],['SUCCEEDED','Working'],
    ['DNS','DNS failed'],['TLS_TIMEOUT','TLS timeout'],['PROXY_TLS','TLS error'],
  ] as const;
  workflow=cases.map(([code],index)=>({...proxy,id:String(index),name:code,status:'SAVED',
    lastTestStatus:code,testCurrent:code==='SUCCEEDED',assignedCount:0}));
  render();
  await rtl.screen.findByText('Working');
  const rows=rtl.screen.getAllByRole('row').slice(1);
  assert.equal(rows.length,cases.length);
  cases.forEach(([code,label],i)=>{
    const row=rtl.within(rows[i]!);
    assert.ok(row.getByText(label));
    assert.equal((row.getByRole('button',{name:'Deploy'}) as HTMLButtonElement).disabled,code!=='SUCCEEDED');
    rtl.fireEvent.click(row.getByText('Test details'));
    if(code==='TUNNEL_TIMEOUT'){
      assert.equal(row.getByText('TCP').nextElementSibling?.textContent,'Succeeded');
      assert.equal(row.getByText('HTTPS tunnel').nextElementSibling?.textContent,'Failed');
      assert.equal(row.getByText('Destination TLS').nextElementSibling?.textContent,'Unverified');
    }
  });
});

test('TCP success allows deployment and offline assignment despite tunnel timeout',async()=>{
  registryEnabled=true;
  offlineAssignmentEnabled=true;
  workflow=[{...proxy,status:'SAVED',capacity:null,assignedCount:0,connectionCurrent:true,testCurrent:false,
    lastTestStatus:'TUNNEL_TIMEOUT',lastLatencyMs:50801,destinations:[
      {host:'google.com',httpStatus:403,latencyMs:120},
      {host:'web.whatsapp.com',code:'CERTIFICATE',latencyMs:240}]}];
  render('/admin/proxies?session='+id);
  await rtl.screen.findByText('TCP connected');
  rtl.fireEvent.click(rtl.screen.getByText('Test details'));
  assert.ok(rtl.screen.getByText('web.whatsapp.com'));
  assert.ok(rtl.screen.getByText(/HTTP 403/));
  assert.ok(rtl.screen.getByText(/Certificate error/));
  const click=async(name:string)=>{
    const button=await rtl.screen.findByRole('button',{name}) as HTMLButtonElement;
    await rtl.waitFor(()=>assert.equal(button.disabled,false));
    rtl.fireEvent.click(button);
  };
  await click('Deploy');
  await rtl.screen.findByText(/Traffic through this proxy is unverified/);
  await click('Confirm');
  await click('Assign / reassign');
  await rtl.screen.findByRole('checkbox',{name:/Workflow session/});
  await click('Confirm');
  await rtl.waitFor(()=>assert.deepEqual(calls.find(c=>c.path.endsWith('/assign-sessions'))?.body,
    {sessionIds:[id],startPolicy:'preserve'}));
});

test('unverified local mode enables Deploy/Assign on untested proxies and failed non-trial sessions',async()=>{
  registryEnabled=true;
  offlineAssignmentEnabled=true;
  allowUnverifiedLocal=true;
  const origFetch=globalThis.fetch;
  globalThis.fetch=async(input,init)=>{
    const path=String(input).replace(/^https?:\/\/[^/]+/,'');
    if(path==='/api/sessions')return json([{id,name:'Failed session',status:'failed'}]);
    return origFetch(input,init);
  };
  try {
    workflow=[{...proxy,status:'SAVED',capacity:null,assignedCount:0,connectionCurrent:false,testCurrent:false,
      lastTestStatus:null,lastLatencyMs:null}];
    render('/admin/proxies?session='+id);
    await rtl.screen.findByText(/Unverified local mode is enabled/);
    const click=async(name:string)=>{
      const button=await rtl.screen.findByRole('button',{name}) as HTMLButtonElement;
      await rtl.waitFor(()=>assert.equal(button.disabled,false));
      rtl.fireEvent.click(button);
    };
    await click('Deploy');
    await click('Confirm');
    await click('Assign / reassign');
    await rtl.screen.findByRole('checkbox',{name:/Failed session/});
    await click('Confirm');
    await rtl.waitFor(()=>assert.deepEqual(calls.find(c=>c.path.endsWith('/assign-sessions'))?.body,
      {sessionIds:[id],startPolicy:'preserve'}));
  } finally {
    globalThis.fetch=origFetch;
  }
});
