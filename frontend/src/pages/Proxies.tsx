import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../components/PageHeader';
import { Modal } from '../components/Modal';
import { ProxyBadge } from '../components/ProxyBadge';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { queryKeys } from '../hooks/queries';
import { proxyApi, sessionApi } from '../services/api';
import type { ProxyScheme, ProxyStartPolicy, SafeProxy, ProxyOperation } from '../types/proxy';
import { UUID_PATTERN, canMutateRoutes, changesRoute, endpointPatch, isOperation, netNewAssignments, proxyErrorCode, safeProxyCode, terminalOperation, validCapacity } from '../utils/proxyPolicy';
import './Proxies.css';

type Action = { kind: 'add' | 'unassign' } | { kind: 'edit' | 'deploy' | 'capacity' | 'assign' | 'delete'; proxy: SafeProxy };
const schemes: ProxyScheme[] = ['http','https','socks4','socks5'];
const randomKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,'0')).join('');

export function Proxies() {
  const {t}=useTranslation();
  useDocumentTitle(t('proxies.title'));
  const client=useQueryClient();
  const [params,setParams]=useSearchParams();
  const rawId=params.get('operation') ?? '';
  const operationId=UUID_PATTERN.test(rawId) ? rawId : '';
  const [resumeId,setResumeId]=useState(operationId);
  const [action,setAction]=useState<Action|null>(null);
  const [busy,setBusy]=useState(false);
  const locked=useRef(false);
  const mounted=useRef(false);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  const [error,setError]=useState<string|null>(null);
  const [notice,setNotice]=useState<string|null>(null);
  const caps=useQuery({queryKey:queryKeys.proxyCapabilities,queryFn:proxyApi.capabilities,retry:false,staleTime:15_000,refetchOnWindowFocus:true});
  const registry=caps.isSuccess && caps.data.registryEnabled === true;
  const mutations=caps.isSuccess && canMutateRoutes(caps.data);
  const inventory=useQuery({queryKey:queryKeys.proxies,queryFn:proxyApi.list,enabled:registry,retry:false,refetchInterval:registry?15_000:false});
  const operation=useQuery({queryKey:queryKeys.proxyOperation(operationId),queryFn:async({signal})=>{
    const result=await proxyApi.operation(operationId,signal);
    if(result.id!==operationId) throw new Error('OPERATION_ID_MISMATCH');
    return result;
  },enabled:registry && !!operationId,retry:false,refetchInterval:q=>q.state.status==='error'||terminalOperation(q.state.data)?false:3000,refetchOnWindowFocus:true});
  const refresh=()=>{void client.invalidateQueries({queryKey:queryKeys.proxyAssignments});void client.invalidateQueries({queryKey:queryKeys.proxies});void client.invalidateQueries({queryKey:queryKeys.sessions});};
  useEffect(()=>{
    if(operation.dataUpdatedAt){void client.invalidateQueries({queryKey:queryKeys.proxyAssignments});void client.invalidateQueries({queryKey:queryKeys.proxies});void client.invalidateQueries({queryKey:queryKeys.sessions});}
  },[operation.dataUpdatedAt,client]);
  function track(id:string) {
    if (!mounted.current) return;
    if (!UUID_PATTERN.test(id)) throw new Error('OPERATION_ID_MISMATCH');
    setNotice(t('proxies.tracking'));setResumeId(id);setParams(current=>{const next=new URLSearchParams(current);next.set('operation',id);return next;},{replace:true});
  }
  async function run(work:()=>Promise<void>, completed?:()=>void) {
    if(locked.current||!mounted.current) return;
    locked.current=true;setBusy(true);setError(null);setNotice(null);
    try {await work();if(mounted.current){completed?.();refresh();}}
    catch(e){if(mounted.current){setError(proxyErrorCode(e));refresh();}}
    finally {locked.current=false;if(mounted.current)setBusy(false);}
  }
  function accepted(result:SafeProxy|ProxyOperation){
    if(!mounted.current)return;
    if(isOperation(result)){track(result.id);setNotice(t('proxies.accepted'));}
    else setNotice(t('proxies.saved'));
  }
  const rows=registry ? inventory.data??[] : [];
  return <div className="proxies-page">
    <PageHeader title={t('proxies.title')} subtitle={t('proxies.subtitle')} actions={<>
      <button className="btn-secondary" disabled={busy} onClick={()=>{void caps.refetch();if(registry)refresh();}}>{t('proxies.refresh')}</button>
      <button className="btn-primary" disabled={!registry||busy||inventory.isError} onClick={()=>setAction({kind:'add'})}>{t('proxies.add')}</button>
    </>}/>
    {caps.isLoading && <p role="status">{t('proxies.loading')}</p>}
    {caps.isError && <p role="alert" className="proxy-warning">{t('proxies.capabilityUnavailable')} ({proxyErrorCode(caps.error)})</p>}
    {caps.isSuccess&&!registry&&<p className="proxy-warning">{t('proxies.registryDisabled')}</p>}
    {registry&&!mutations&&<p className="proxy-warning">{t('proxies.mutationsDisabled')}</p>}
    {error&&!action&&<p role="alert" className="proxy-warning">{t('proxies.requestFailed')}: {error}</p>}
    {notice&&<p role="status">{notice}</p>}
    {registry&&<>
      <section className="proxy-operation-panel">
        <h2>{t('proxies.operations')}</h2>
        <form className="proxy-inline" onSubmit={e=>{e.preventDefault();if(UUID_PATTERN.test(resumeId.trim()))track(resumeId.trim());}}>
          <label htmlFor="proxy-operation-id">{t('proxies.operationId')}</label>
          <input id="proxy-operation-id" value={resumeId} onChange={e=>setResumeId(e.target.value)} maxLength={36} dir="ltr"/>
          <button className="btn-secondary" disabled={!UUID_PATTERN.test(resumeId.trim())||busy}>{t('proxies.track')}</button>
          {operationId&&<button type="button" className="btn-secondary" onClick={()=>void operation.refetch()} disabled={operation.isFetching||busy}>{t('proxies.refresh')}</button>}
        </form>
        {operationId&&operation.isLoading&&<p role="status">{t('proxies.loading')}</p>}
        {operation.isError&&<p role="alert">{t('proxies.requestFailed')}: {proxyErrorCode(operation.error)}</p>}
        {operation.data&&<div>
          <p><strong>{t(`proxies.state.${operation.data.status}`)}</strong> · {operation.data.succeededCount}/{operation.data.affectedCount} {t('proxies.succeeded')} · {operation.data.pendingCount} {t('proxies.pending')} · {operation.data.failedCount} {t('proxies.failed')} · {operation.data.supersededCount} {t('proxies.superseded')}</p>
          {operation.data.lastErrorCode&&<p>{safeProxyCode(operation.data.lastErrorCode)??'UNKNOWN_PROXY_ERROR'}</p>}
          {operation.data.status==='FAILED'&&<p className="proxy-warning">{t('proxies.recoveryRequired')}</p>}
          <ul className="proxy-job-list">{operation.data.sessions.map(job=><li key={job.sessionId}>
            <code dir="ltr">{job.sessionId}</code><span>{t(`proxies.state.${job.status}`)}</span>
            {job.retirementPending&&<span>{t('proxies.retirementPending')}</span>}
            {job.lastErrorCode&&<span>{safeProxyCode(job.lastErrorCode)??'UNKNOWN_PROXY_ERROR'}</span>}
            <span>{t('proxies.attempts')}: {job.attempts}</span>
            {job.status==='FAILED'&&<button className="btn-secondary" disabled={!mutations||busy||operation.isError} onClick={()=>void run(async()=>{await proxyApi.retry(operationId,job.sessionId,job.attempts);if(mounted.current)await operation.refetch();})}>{t('proxies.retry')}</button>}
          </li>)}</ul>
        </div>}
      </section>
      <p className="proxy-probe-hint">{t('proxies.probeHint')}</p>
      <div className="proxy-inline"><button className="btn-secondary" disabled={!mutations||busy} onClick={()=>setAction({kind:'unassign'})}>{t('proxies.unassign')}</button></div>
      {inventory.isLoading&&<p role="status">{t('proxies.loading')}</p>}
      {inventory.isError&&<p role="alert">{t('proxies.requestFailed')}: {proxyErrorCode(inventory.error)}</p>}
      {inventory.isSuccess&&rows.length===0&&<p>{t('proxies.empty')}</p>}
      <section className="proxy-grid">{rows.map(proxy=>{
        const deleting=proxy.status==='DELETING';const disabled=busy||deleting||inventory.isError;
        return <article key={proxy.id} className="proxy-card">
          <header><h2>{proxy.name}</h2><span className="proxy-state">{t(`proxies.state.${proxy.status}`)}</span></header>
          <code dir="ltr">{proxy.scheme}://{proxy.host.includes(':')&&!proxy.host.startsWith('[')?`[${proxy.host}]`:proxy.host}:{proxy.port}</code>
          <dl><div><dt>{t('proxies.capacity')}</dt><dd>{proxy.assignedCount} / {proxy.capacity??'—'} · {t('proxies.free')}: {proxy.freeCount??'—'}</dd></div>
          <div><dt>{t('proxies.authentication')}</dt><dd>{t(proxy.secretRequired?'proxies.secretRequired':proxy.authenticationConfigured?'proxies.configured':'proxies.none')}</dd></div>
          <div><dt>{t('proxies.test')}</dt><dd>{proxy.lastTestStatus==='SUCCEEDED'||proxy.lastTestStatus==='FAILED'?t(`proxies.state.${proxy.lastTestStatus}`):safeProxyCode(proxy.lastTestStatus)??'—'} · {proxy.lastExitIp??'—'} · {proxy.lastLatencyMs??'—'} ms</dd></div>
          {proxy.lastTestAt&&<div><dt>{t('proxies.testedAt')}</dt><dd>{new Date(proxy.lastTestAt).toLocaleString()}</dd></div>}</dl>
          <div className="proxy-actions">
            <button className="btn-secondary" disabled={disabled} onClick={()=>void run(async()=>{const result=await proxyApi.test(proxy.id);if(mounted.current)setNotice(`${result.ok?t('proxies.state.SUCCEEDED'):safeProxyCode(result.code)??'UNKNOWN_PROXY_ERROR'} · ${result.latencyMs} ms${result.ok?` · ${result.ip}`:''}`);})}>{t('proxies.test')}</button>
            <button className="btn-secondary" disabled={disabled} onClick={()=>setAction({kind:'edit',proxy})}>{t('proxies.edit')}</button>
            <button className="btn-primary" disabled={disabled} onClick={()=>setAction({kind:proxy.status==='SAVED'?'deploy':'capacity',proxy})}>{t(proxy.status==='SAVED'?'proxies.deploy':'proxies.manageCapacity')}</button>
            <button className="btn-secondary" disabled={disabled||!mutations||proxy.status!=='DEPLOYED'} onClick={()=>setAction({kind:'assign',proxy})}>{t('proxies.assign')}</button>
            <button className="btn-danger" disabled={disabled||!mutations} onClick={()=>setAction({kind:'delete',proxy})}>{t('proxies.delete')}</button>
          </div>
        </article>;
      })}</section>
    </>}
    {action&&<ProxyDialog action={action} registry={registry&&!inventory.isError} mutations={mutations} busy={busy} error={error} close={()=>{if(!locked.current){setAction(null);setError(null);}}} submit={async work=>run(async()=>{await work(accepted,track);},()=>setAction(null))}/>}
  </div>;
}

type Work = (accept:(result:SafeProxy|ProxyOperation)=>void, track:(id:string)=>void)=>Promise<void>;
function ProxyDialog({action,registry,mutations,busy,error,close,submit}:{action:Action;registry:boolean;mutations:boolean;busy:boolean;error:string|null;close:()=>void;submit:(work:Work)=>Promise<void>}) {
  const {t}=useTranslation();
  const client=useQueryClient();
  const proxy='proxy' in action?action.proxy:undefined;
  const [name,setName]=useState(proxy?.name??'');const [scheme,setScheme]=useState<ProxyScheme>(proxy?.scheme??'http');
  const [host,setHost]=useState(proxy?.host??'');const [port,setPort]=useState(String(proxy?.port??8080));
  const [secret,setSecret]=useState<'retain'|'remove'|'replace'>(action.kind==='add'?'remove':'retain');
  const [username,setUsername]=useState('');const [password,setPassword]=useState('');const [showPassword,setShowPassword]=useState(false);
  const [capacity,setCapacity]=useState(String(proxy?.capacity??1));
  const [ids,setIds]=useState<string[]>([]);const [search,setSearch]=useState('');const [start,setStart]=useState<ProxyStartPolicy>('preserve');
  const lastKey=useRef<{payload:string;key:string}|null>(null);
  const keyFor=(payload:unknown)=>{
    const value=JSON.stringify(payload);
    const previous=lastKey.current;
    if(previous?.payload===value)return previous.key;
    const key=randomKey();lastKey.current={payload:value,key};return key;
  };
  const selection=action.kind==='assign'||action.kind==='unassign'||action.kind==='deploy';
  const sessions=useQuery({queryKey:queryKeys.sessions,queryFn:sessionApi.list,enabled:registry&&mutations&&selection,retry:false});
  const assignments=useQuery({queryKey:queryKeys.proxyAssignments,queryFn:proxyApi.assignments,enabled:registry&&mutations&&selection,retry:false,staleTime:0});
  const proxyInventory=client.getQueryData<SafeProxy[]>(queryKeys.proxies)??[];
  const bindingBySession=new Map((assignments.data??[]).map(binding=>[binding.sessionId,binding.proxyId]));
  const netNew=proxy&&assignments.isSuccess?netNewAssignments(ids,assignments.data,proxy.id):null;
  const sessionRows=sessions.data??[];
  const endpoint={name:name.trim(),scheme,host:host.trim(),port:Number(port)};
  const endpointValid=!!endpoint.name&&endpoint.name.length<=100&&!!endpoint.host&&endpoint.host.length<=253&& !/[\s/@?#]/.test(endpoint.host)&&validCapacity(port)&&Number(port)<=65535;
  const credsValid=secret!=='replace'||(username.length>=1&&username.length<=255&&password.length>=1&&password.length<=1024&&!/[\x00-\x1f\x7f]/.test(username+password)&&scheme!=='socks4');
  const patch=proxy?endpointPatch(proxy,endpoint,secret,username,password):{};
  let allowed=registry;
  if(action.kind==='add'||action.kind==='edit')allowed=allowed&&endpointValid&&credsValid&&(action.kind==='add'||Object.keys(patch).length>0)&&(!proxy?.assignedCount||!changesRoute(patch)||mutations);
  if(action.kind==='deploy'||action.kind==='capacity')allowed=allowed&&validCapacity(capacity,proxy?.assignedCount??0);
  if(action.kind==='assign'||action.kind==='unassign'||action.kind==='delete'||ids.length>0)allowed=allowed&&mutations;
  if(action.kind==='assign'||action.kind==='unassign')allowed=allowed&&ids.length>0;
  if(ids.length>0)allowed=allowed&&sessions.isSuccess&&assignments.isSuccess&&ids.every(id=>sessionRows.some(s=>s.id===id));
  if(ids.length>500)allowed=false;
  function onSubmit(e:FormEvent){e.preventDefault();if(!allowed||busy)return;
    const selected=[...ids].sort();
    // Credentials remain local to this mounted dialog, not a mutation/query cache.
    // Clear immediately when submitting, even on a rejected response.
    const credentials=secret==='replace'?{username,password}:{};
    setUsername('');setPassword('');setShowPassword(false);
    void submit(async(accept,track)=>{
      switch(action.kind){
        case 'add':accept(await proxyApi.create({...endpoint,authMethod:secret==='replace'?'username-password':'none',...credentials}));break;
        case 'edit':accept(await proxyApi.edit(action.proxy.id,patch));break;
        case 'capacity':accept(await proxyApi.capacity(action.proxy.id,Number(capacity)));break;
        case 'deploy':accept(await proxyApi.deploy(action.proxy.id,Number(capacity),selected,selected.length?start:'preserve',selected.length?keyFor([selected,capacity,start]):undefined));break;
        case 'assign':accept(await proxyApi.assign(action.proxy.id,selected,start,keyFor([selected,start])));break;
        case 'unassign':accept(await proxyApi.assignSession(selected[0]!,null,start,keyFor([selected,start])));break;
        case 'delete':track((await proxyApi.remove(action.proxy.id)).operationId);break;
      }
    });
  }
  return <Modal open title={t(`proxies.${action.kind==='capacity'?'manageCapacity':action.kind}`)} onClose={close} hideCloseButton={busy} closeLabel={t('proxies.cancel')} className="proxy-modal" footer={<>
    <button className="btn-secondary" disabled={busy} onClick={close}>{t('proxies.cancel')}</button>
    <button className={action.kind==='delete'?'btn-danger':'btn-primary'} form="proxy-action-form" type="submit" disabled={!allowed||busy}>{t(busy?'proxies.loading':'proxies.confirm')}</button>
  </>}>
    <form id="proxy-action-form" className="proxy-form" onSubmit={onSubmit} autoComplete="off">
      {error&&<p role="alert" className="proxy-warning">{t('proxies.requestFailed')}: {error}</p>}
      <fieldset disabled={busy}>
      {(action.kind==='add'||action.kind==='edit')&&<>
        <label>{t('proxies.name')}<input required maxLength={100} value={name} onChange={e=>setName(e.target.value)}/></label>
        <label>{t('proxies.scheme')}<select value={scheme} onChange={e=>setScheme(e.target.value as ProxyScheme)}>{schemes.map(s=><option key={s}>{s}</option>)}</select></label>
        <label>{t('proxies.host')}<input required maxLength={253} dir="ltr" value={host} onChange={e=>setHost(e.target.value)}/></label>
        <label>{t('proxies.port')}<input type="number" required min={1} max={65535} step={1} value={port} onChange={e=>setPort(e.target.value)}/></label>
        <label>{t('proxies.authentication')}<select value={secret} onChange={e=>{setSecret(e.target.value as typeof secret);setUsername('');setPassword('');setShowPassword(false);}}>
          {action.kind==='edit'&&<option value="retain">{t('proxies.retain')}</option>}<option value="remove">{t(action.kind==='add'?'proxies.none':'proxies.removeSecret')}</option><option value="replace">{t('proxies.replaceSecret')}</option>
        </select></label>
        {secret==='replace'&&<><label>{t('proxies.username')}<input autoComplete="off" required maxLength={255} value={username} onChange={e=>setUsername(e.target.value)}/></label><label>{t('proxies.password')}<input type={showPassword?'text':'password'} autoComplete="new-password" required maxLength={1024} value={password} onChange={e=>setPassword(e.target.value)}/></label><button type="button" className="btn-secondary" aria-pressed={showPassword} onClick={()=>setShowPassword(value=>!value)}>{t(showPassword?'proxies.hidePassword':'proxies.showPassword')}</button></>}
        {!!proxy?.assignedCount&&changesRoute(patch)&&<p className="proxy-warning">{t(mutations?'proxies.routeChangeWarning':'proxies.mutationsDisabled')}</p>}
      </>}
      {(action.kind==='deploy'||action.kind==='capacity')&&<label>{t('proxies.capacity')} ({t('proxies.assigned')}: {proxy?.assignedCount??0})<input type="number" min={Math.max(1,proxy?.assignedCount??0)} max={2147483647} step={1} required value={capacity} onChange={e=>setCapacity(e.target.value)}/></label>}
      {action.kind==='deploy'&&<p>{t('proxies.emptyDeployment')}</p>}
      {selection&&mutations&&<>
        <label>{t('proxies.searchSessions')}<input value={search} onChange={e=>setSearch(e.target.value)}/></label>
        {sessions.isLoading&&<p>{t('proxies.loading')}</p>}{sessions.isError&&<p role="alert">{t('proxies.requestFailed')}: {proxyErrorCode(sessions.error)}</p>}
        {assignments.isError&&<p role="alert">{t('proxies.requestFailed')}: {proxyErrorCode(assignments.error)}</p>}
        <div className="proxy-session-list">{sessionRows.filter(s=>`${s.name} ${s.id}`.toLowerCase().includes(search.toLowerCase())).map(s=><label key={s.id}>
          <input type={action.kind==='unassign'?'radio':'checkbox'} name={action.kind==='unassign'?'unassign-session':undefined} checked={ids.includes(s.id)} disabled={action.kind!=='unassign'&&!ids.includes(s.id)&&ids.length>=500} onChange={e=>setIds(current=>action.kind==='unassign'?[s.id]:e.target.checked?[...current,s.id]:current.filter(id=>id!==s.id))}/>
          <span>{s.name} · {t(`sessionStatus.${s.status}`)}</span><ProxyBadge proxy={s.proxy}/>
          {assignments.isSuccess&&bindingBySession.has(s.id)&&<span>{proxyInventory.find(p=>p.id===bindingBySession.get(s.id))?.name??bindingBySession.get(s.id)}</span>}
        </label>)}</div>
        <p>{t('proxies.unknownAssignment')}</p>
        {netNew!==null&&<p>{t('proxies.estimatedNewSlots')}: {netNew} · {t('proxies.free')}: {action.kind==='deploy'&&validCapacity(capacity)?Number(capacity)-(proxy?.assignedCount??0):proxy?.freeCount??'—'}</p>}
        <p>{t('proxies.selected')}: {ids.length} / {action.kind==='unassign'?1:500}</p>
        {ids.length>0&&<><label>{t('proxies.startPolicy')}<select value={start} onChange={e=>setStart(e.target.value as ProxyStartPolicy)}><option value="preserve">{t('proxies.preserve')}</option><option value="start">{t('proxies.start')}</option></select></label><p>{t('proxies.routeChangeWarning')}</p></>}
      </>}
      {action.kind==='delete'&&<><p>{t('proxies.deleteWarning')}</p><p>{t('proxies.estimatedAffected')}: {action.proxy.assignedCount}</p></>}
      </fieldset>
    </form>
  </Modal>;
}
