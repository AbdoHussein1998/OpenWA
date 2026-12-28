import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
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
const reachable=(proxy:SafeProxy)=>proxy.connectionCurrent===true||proxy.testCurrent===true;
const schemes: ProxyScheme[] = ['http','https','socks4','socks5'];
const randomKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,'0')).join('');

export function Proxies() {
  const {t}=useTranslation();
  useDocumentTitle(t('proxies.title'));
  const client=useQueryClient();
  const [params,setParams]=useSearchParams();
  const rawId=params.get('operation') ?? '';
  const operationId=UUID_PATTERN.test(rawId) ? rawId : '';
  const rawSessionParam = params.get('session') ?? '';
  const requestedSessionId = UUID_PATTERN.test(rawSessionParam) ? rawSessionParam : '';
  const requestedSessionQuery = useQuery({
    queryKey: queryKeys.sessions,
    queryFn: sessionApi.list,
    enabled: !!requestedSessionId,
    retry: false,
  });
  const requestedSession = requestedSessionId
    ? requestedSessionQuery.data?.find(s => s.id === requestedSessionId)
    : undefined;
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
  const offline=registry&&!mutations&&caps.data?.offlineAssignmentEnabled===true;
  const allowUnverified=offline&&caps.data?.allowUnverifiedLocal===true;
  const [filter,setFilter]=useState('');
  const [testing,setTesting]=useState('');
  const [cooldown,setCooldown]=useState<{id:string;until:number}|null>(null);
  const [now,setNow]=useState(Date.now);
  useEffect(()=>{
    if(!cooldown)return;
    const timer=setInterval(()=>{
      const time=Date.now();
      setNow(time);
      if(time>=cooldown.until)setCooldown(null);
    },250);
    return ()=>clearInterval(timer);
  },[cooldown]);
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
    setResumeId(id);setParams(current=>{const next=new URLSearchParams(current);next.set('operation',id);return next;},{replace:true});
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
    if(isOperation(result)){track(result.id);if(!terminalOperation(result))setNotice(t('proxies.accepted'));}
    else setNotice(t('proxies.saved'));
  }
  const rows=registry ? inventory.data??[] : [];
  const visible=rows.filter(row=>[row.name,row.scheme,row.host,String(row.port),row.lastExitIp]
    .some(value=>value?.toLowerCase().includes(filter.trim().toLowerCase())));
  function testProxy(proxy:SafeProxy){
    void run(async()=>{
      const started=Date.now();
      setTesting(proxy.id);
      try{
        const result=await proxyApi.test(proxy.id);
        if(!mounted.current)return;
        client.setQueryData<SafeProxy[]>(queryKeys.proxies,old=>old?.map(row=>row.id===proxy.id?{
          ...row,lastTestStatus:result.ok?'SUCCEEDED':result.code,lastLatencyMs:result.latencyMs,
          lastExitIp:result.ok?result.ip:null,lastTestAt:result.testedAt,testCurrent:result.ok,
          connectionCurrent:result.ok,destinations:result.destinations
        }:row));
        if(Date.now()<started+3000){setNow(Date.now());setCooldown({id:proxy.id,until:started+3000});}
      }catch(e){
        if(proxyErrorCode(e)!=='PROXY_TEST_RATE_LIMITED')throw e;
        const seconds=Number((e as {retryAfterSeconds?:number}).retryAfterSeconds);
        const wait=Number.isFinite(seconds)&&seconds>0?Math.min(60,seconds):3;
        setNow(Date.now());
        setCooldown({id:wait>3?'all':proxy.id,until:Date.now()+wait*1000});
      }finally{if(mounted.current)setTesting('');}
    });
  }
  return <div className="proxies-page">
    <PageHeader title={t('proxies.title')} subtitle={t('proxies.subtitle')} actions={<>
      <button className="btn-secondary" disabled={busy} onClick={()=>{void caps.refetch();if(registry)refresh();}}>{t('proxies.refresh')}</button>
      <button className="btn-primary" disabled={!registry||busy||inventory.isError} onClick={()=>setAction({kind:'add'})}>{t('proxies.add')}</button>
    </>}/>
    {requestedSessionId && (
      <div className="proxy-context-banner" role="status">
        <div className="proxy-context-info">
          <strong>{t('proxies.selectedSessionContext', { defaultValue: 'Requested session:' })}</strong>
          <span dir="auto">{requestedSession ? requestedSession.name : requestedSessionId.slice(0, 12)}</span>
          {requestedSession && (
            <>
              <ProxyBadge proxy={requestedSession.proxy} />
              <span>{t(`sessionStatus.${requestedSession.status}`, { defaultValue: requestedSession.status })}</span>
            </>
          )}
        </div>
        <Link className="btn-secondary" to="/sessions">
          {t('proxies.returnToSessions', { defaultValue: 'Back to Sessions' })}
        </Link>
      </div>
    )}
    {caps.isLoading && <p role="status">{t('proxies.loading')}</p>}
    {caps.isError && <p role="alert" className="proxy-warning">{t('proxies.capabilityUnavailable')} ({proxyErrorCode(caps.error)})</p>}
    {caps.isSuccess&&!registry&&<p className="proxy-warning">{t('proxies.registryDisabled')}</p>}
    {registry&&!mutations&&!offline&&<p className="proxy-warning">{t('proxies.mutationsDisabled')}</p>}
    {error&&!action&&<p role="alert" className="proxy-warning">{t('proxies.requestFailed')}: {error==='PROXY_OFFLINE_ONLY'?t('proxies.offlineHint'):error}</p>}
    {notice&&<p role="status">{notice}</p>}
    {registry&&<>
      <div className="proxy-toolbar">
        <input type="search" aria-label={t('proxies.search')} placeholder={t('proxies.search')} value={filter} onChange={e=>setFilter(e.target.value)}/>
        <span>{visible.length} / {rows.length}</span>
        <button className="btn-secondary" disabled={!(mutations||offline)||busy||!rows.some(p=>p.assignedCount>0)} onClick={()=>setAction({kind:'unassign'})}>{t('proxies.unassign')}</button>
      </div>
      {inventory.isLoading&&<p role="status">{t('proxies.loading')}</p>}
      {inventory.isError&&<p role="alert">{t('proxies.requestFailed')}: {proxyErrorCode(inventory.error)}</p>}
      {inventory.isSuccess&&!visible.length&&<p>{t('proxies.empty')}</p>}
      {!!visible.length&&<div className="proxy-table-wrap">
        <table className="proxy-table" aria-label={t('proxies.title')}>
          <thead><tr>
            <th scope="col">{t('proxies.name')}</th>
            <th scope="col">{t('proxies.test')}</th>
            <th scope="col">{t('proxies.capacity')}</th>
            <th scope="col">{t('proxies.engineEligibility')}</th>
            <th scope="col">{t('proxies.actions')}</th>
          </tr></thead>
          <tbody>{visible.map(proxy=>{
            const disabled=busy||proxy.status==='DELETING'||inventory.isError;
            const saved=proxy.status==='SAVED';
            const eligible=offline ? (allowUnverified||reachable(proxy)) :
              mutations&&proxy.testCurrent===true&&proxy.engineEligibility==='verified'&&!proxy.deferredReason;
            const pending=testing===proxy.id;
            const wait=cooldown&&(cooldown.id===proxy.id||cooldown.id==='all')?Math.max(0,Math.ceil((cooldown.until-now)/1000)):0;
            return <tr key={proxy.id}>
              <th scope="row"><strong>{proxy.name}</strong>
                <code dir="ltr">{proxy.scheme}://{proxy.host.includes(':')&&!proxy.host.startsWith('[')?'['+proxy.host+']':proxy.host}:{proxy.port}</code>
                <small>{t('proxies.authentication')} · {t(proxy.secretRequired?'proxies.secretRequired':proxy.authenticationConfigured?'proxies.configured':'proxies.none')}</small>
              </th>
              <td data-label={t('proxies.test')} aria-live="polite">
                <ProxyTestStatus proxy={proxy} pending={pending}/>
              </td>
              <td data-label={t('proxies.capacity')}><span className={'proxy-pill '+(proxy.status==='DEPLOYED'?'pending':'idle')}>{t('proxies.state.'+proxy.status)}</span>
                {proxy.capacity!=null&&<small>{proxy.assignedCount} / {proxy.capacity} · {t('proxies.free')} {proxy.freeCount}</small>}
              </td>
              <td data-label={t('proxies.engineEligibility')}>{t('proxies.eligibility.'+(proxy.engineEligibility??'unknown'))}
                {proxy.deferredReason&&proxy.testCurrent&&!offline&&<small>{safeProxyCode(proxy.deferredReason)??'UNKNOWN_PROXY_ERROR'}</small>}
              </td>
              <td><div className="proxy-actions">
                <button className="btn-secondary" disabled={disabled||wait>0} onClick={()=>testProxy(proxy)}>{wait?t('proxies.wait',{count:wait}):t('proxies.test')}</button>
                <button className="btn-primary" disabled={disabled||(saved&&!allowUnverified&&!reachable(proxy))} title={saved&&!allowUnverified&&!reachable(proxy)?t('proxies.testRequired'):undefined} onClick={()=>setAction({kind:saved?'deploy':'capacity',proxy})}>{t(saved?'proxies.deploy':'proxies.manageCapacity')}</button>
                <button className="btn-secondary" disabled={disabled||!eligible||proxy.status!=='DEPLOYED'||proxy.freeCount===0} onClick={()=>setAction({kind:'assign',proxy})}>{t('proxies.assign')}</button>
                <button className="btn-secondary" disabled={disabled} onClick={()=>setAction({kind:'edit',proxy})}>{t('proxies.edit')}</button>
                <button className="btn-danger" disabled={disabled||(!mutations&&proxy.assignedCount!==0)} onClick={()=>setAction({kind:'delete',proxy})}>{t('proxies.delete')}</button>
              </div></td>
            </tr>;
          })}</tbody>
        </table>
      </div>}
      <div className="proxy-notes">
        <p>{t('proxies.testRequired')}</p>
        {offline&&<p>{t('proxies.offlineHint')}</p>}
        {allowUnverified&&<p className="proxy-warning">{t('proxies.unverifiedLocalHint')}</p>}
      </div>
      <details className="proxy-operation-panel" key={operationId} open={!!operationId}>
        <summary>{t('proxies.operations')}</summary>
        <p>{t('proxies.routingHint')}</p>
        <form className="proxy-inline" onSubmit={e=>{e.preventDefault();if(UUID_PATTERN.test(resumeId.trim()))track(resumeId.trim());}}>
          <label htmlFor="proxy-operation-id">{t('proxies.operationId')}</label>
          <input id="proxy-operation-id" value={resumeId} onChange={e=>setResumeId(e.target.value)} maxLength={36} dir="ltr"/>
          <button className="btn-secondary" disabled={!UUID_PATTERN.test(resumeId.trim())||busy}>{t('proxies.track')}</button>
          {operationId&&<button type="button" className="btn-secondary" onClick={()=>void operation.refetch()} disabled={operation.isFetching||busy}>{t('proxies.refresh')}</button>}
        </form>
        {operationId&&operation.isLoading&&<p role="status">{t('proxies.loading')}</p>}
        {operation.isError&&<p role="alert">{t('proxies.requestFailed')}: {proxyErrorCode(operation.error)}</p>}
        {operation.data&&<div>
          <p><strong>{t(`proxies.state.${operation.data.status}`)}</strong> · {operation.data.affectedCount===0?t('proxies.noChanges'):<>{operation.data.succeededCount}/{operation.data.affectedCount} {t('proxies.succeeded')} · {operation.data.pendingCount} {t('proxies.pending')} · {operation.data.failedCount} {t('proxies.failed')} · {operation.data.supersededCount} {t('proxies.superseded')}</>}</p>
          {operation.data.lastErrorCode&&<p>{safeProxyCode(operation.data.lastErrorCode)??'UNKNOWN_PROXY_ERROR'}</p>}
          {operation.data.status==='FAILED'&&<p className="proxy-warning">{t('proxies.recoveryRequired')}</p>}
          <ul className="proxy-job-list">{operation.data.sessions.map(job=><li key={job.sessionId}>
            <code dir="ltr">{job.sessionId}</code><span>{t(`proxies.state.${job.status}`)}</span>
            {job.retirementPending&&<span>{t('proxies.retirementPending')}</span>}
            {job.lastErrorCode&&<span>{safeProxyCode(job.lastErrorCode)??'UNKNOWN_PROXY_ERROR'}</span>}
            <span>{t('proxies.attempts')}: {job.attempts}</span>
            {job.status==='FAILED'&&<button className="btn-secondary" disabled={!registry||caps.data?.retryEnabled!==true||busy||operation.isError} onClick={()=>void run(async()=>{await proxyApi.retry(operationId,job.sessionId,job.attempts);if(mounted.current)await operation.refetch();})}>{t('proxies.retry')}</button>}
          </li>)}</ul>
        </div>}
      </details>
    </>}
    {action&&<ProxyDialog offline={offline} allowUnverified={allowUnverified} action={action} registry={registry&&!inventory.isError} mutations={mutations} busy={busy} error={error} close={()=>{if(!locked.current){setAction(null);setError(null);}}} submit={async work=>run(async()=>{await work(accepted,track);},()=>setAction(null))}/>}
  </div>;
}

type Work = (accept:(result:SafeProxy|ProxyOperation)=>void, track:(id:string)=>void)=>Promise<void>;
function ProxyDialog({offline,allowUnverified,action,registry,mutations,busy,error,close,submit}:{offline:boolean;allowUnverified:boolean;action:Action;registry:boolean;mutations:boolean;busy:boolean;error:string|null;close:()=>void;submit:(work:Work)=>Promise<void>}) {
  const {t}=useTranslation();
  const client=useQueryClient();
  const proxy='proxy' in action?action.proxy:undefined;
  const [name,setName]=useState(proxy?.name??'');const [scheme,setScheme]=useState<ProxyScheme>(proxy?.scheme??'http');
  const [host,setHost]=useState(proxy?.host??'');const [port,setPort]=useState(String(proxy?.port??8080));
  const [secret,setSecret]=useState<'retain'|'remove'|'replace'>(action.kind==='add'?'remove':'retain');
  const [username,setUsername]=useState('');const [password,setPassword]=useState('');const [showPassword,setShowPassword]=useState(false);
  const [capacity,setCapacity]=useState(String(proxy?.capacity??1));
  const [params]=useSearchParams();
  const requested=params.get('session')??'';
  const [ids,setIds]=useState<string[]>(()=>action.kind==='assign'&&UUID_PATTERN.test(requested)?[requested]:[]);
  const [search,setSearch]=useState('');const [start,setStart]=useState<ProxyStartPolicy>('preserve');
  const lastKey=useRef<{payload:string;key:string}|null>(null);
  const keyFor=(payload:unknown)=>{
    const value=JSON.stringify(payload);
    const previous=lastKey.current;
    if(previous?.payload===value)return previous.key;
    const key=randomKey();lastKey.current={payload:value,key};return key;
  };
  const selection=action.kind==='assign'||action.kind==='unassign'||action.kind==='deploy';
  const canSelect=mutations||(offline&&action.kind!=='deploy');
  const sessions=useQuery({queryKey:queryKeys.sessions,queryFn:sessionApi.list,enabled:registry&&canSelect&&selection,retry:false});
  const assignments=useQuery({queryKey:queryKeys.proxyAssignments,queryFn:proxyApi.assignments,enabled:registry&&canSelect&&selection,retry:false,staleTime:0});
  const proxyInventory=client.getQueryData<SafeProxy[]>(queryKeys.proxies)??[];
  const bindingBySession=new Map((assignments.data??[]).map(binding=>[binding.sessionId,binding]));
  const netNew=proxy&&assignments.isSuccess?netNewAssignments(ids,assignments.data,proxy.id):null;
  const trialId=client.getQueryData<{trialSessionId?:string}>(queryKeys.proxyCapabilities)?.trialSessionId;
  const sessionRows=(sessions.data??[]).filter(s=>!offline||(
    (s.status==='created'||s.status==='disconnected'||
      (allowUnverified&&s.status==='failed'&&action.kind!=='unassign')||
      (s.id===trialId&&s.status==='failed'&&!s.phone&&!s.connectedAt&&s.proxy?.source==='managed'&&action.kind!=='unassign'))&&
    !s.engineLoaded&&s.proxy?.source!=='legacy'&&
    (action.kind==='unassign'?bindingBySession.has(s.id):bindingBySession.get(s.id)?.proxyId!==proxy?.id)
  ));
  const endpoint={name:name.trim(),scheme,host:host.trim(),port:Number(port)};
  const endpointValid=!!endpoint.name&&endpoint.name.length<=100&&!!endpoint.host&&endpoint.host.length<=253&& !/[\s/@?#]/.test(endpoint.host)&&validCapacity(port)&&Number(port)<=65535;
  const hasControlChar = (value: string) => {
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code <= 0x1f || code === 0x7f) return true;
    }
    return false;
  };
  const credsValid=secret!=='replace'||(username.length>=1&&username.length<=255&&password.length>=1&&password.length<=1024&&!hasControlChar(username+password)&&scheme!=='socks4');
  const patch=proxy?endpointPatch(proxy,endpoint,secret,username,password):{};
  let allowed=registry;
  if(action.kind==='deploy'||action.kind==='assign') {
    const current=proxyInventory.find(item=>item.id===proxy?.id);
    allowed=allowed&&!!current&&(allowUnverified||reachable(current))&&
      (!ids.length||offline||(current.testCurrent===true&&current.engineEligibility==='verified'));
  }
  if(action.kind==='add'||action.kind==='edit')allowed=allowed&&endpointValid&&credsValid&&(action.kind==='add'||Object.keys(patch).length>0)&&(!proxy?.assignedCount||!changesRoute(patch)||mutations);
  if(action.kind==='deploy'||action.kind==='capacity')allowed=allowed&&validCapacity(capacity,proxy?.assignedCount??0);
  if(action.kind==='delete'&&proxy?.assignedCount!==0)allowed=allowed&&mutations;
  if(action.kind==='assign'||action.kind==='unassign'||ids.length>0)allowed=allowed&&canSelect;
  if(action.kind==='assign'||action.kind==='unassign')allowed=allowed&&ids.length>0;
  if(ids.length>0)allowed=allowed&&sessions.isSuccess&&assignments.isSuccess&&ids.every(id=>sessionRows.some(s=>s.id===id));
  if(ids.length>500)allowed=false;
  if(netNew!==null && netNew>0) {
    const free=action.kind==='deploy'?Number(capacity):proxyInventory.find(item=>item.id===proxy?.id)?.freeCount;
    if(free==null || netNew>free) allowed=false;
  }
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
      {error&&<p role="alert" className="proxy-warning">{t('proxies.requestFailed')}: {error==='PROXY_OFFLINE_ONLY'?t('proxies.offlineHint'):error}</p>}
      <fieldset disabled={busy}>
      {(action.kind==='add'||action.kind==='edit')&&<>
        <label>{t('proxies.name')}<input required maxLength={100} value={name} onChange={e=>setName(e.target.value)}/></label>
        <label>{t('proxies.scheme')}<select value={scheme} onChange={e=>{
          const next=e.target.value as ProxyScheme;
          setScheme(next);
          if(next==='socks4'){setSecret('remove');setUsername('');setPassword('');setShowPassword(false);}
          else if(scheme==='socks4'&&action.kind==='edit')setSecret('retain');
        }}>{schemes.map(s=><option key={s} value={s}>{s.toUpperCase()}</option>)}</select></label>
        <label>{t('proxies.host')}<input required maxLength={253} dir="ltr" value={host} onChange={e=>setHost(e.target.value)}/></label>
        <label>{t('proxies.port')}<input type="number" required min={1} max={65535} step={1} value={port} onChange={e=>setPort(e.target.value)}/></label>
        <label>{t('proxies.authentication')}<select value={secret} onChange={e=>{setSecret(e.target.value as typeof secret);setUsername('');setPassword('');setShowPassword(false);}}>
          {action.kind==='edit'&&(scheme!=='socks4'||proxy?.scheme==='socks4')&&<option value="retain">{t('proxies.retain')}</option>}<option value="remove">{t(action.kind==='add'?'proxies.none':'proxies.removeSecret')}</option>{scheme!=='socks4'&&<option value="replace">{t('proxies.replaceSecret')}</option>}
        </select></label>
        {secret==='replace'&&<><label>{t('proxies.username')}<input autoComplete="off" required maxLength={255} value={username} onChange={e=>setUsername(e.target.value)}/></label><label>{t('proxies.password')}<input type={showPassword?'text':'password'} autoComplete="new-password" required maxLength={1024} value={password} onChange={e=>setPassword(e.target.value)}/></label><button type="button" className="btn-secondary" aria-pressed={showPassword} onClick={()=>setShowPassword(value=>!value)}>{t(showPassword?'proxies.hidePassword':'proxies.showPassword')}</button></>}
        {!!proxy?.assignedCount&&changesRoute(patch)&&<p className="proxy-warning">{t(mutations?'proxies.routeChangeWarning':'proxies.mutationsDisabled')}</p>}
      </>}
      {(action.kind==='deploy'||action.kind==='capacity')&&<label>{t('proxies.capacity')} ({t('proxies.assigned')}: {proxy?.assignedCount??0})<input type="number" min={Math.max(1,proxy?.assignedCount??0)} max={2147483647} step={1} required value={capacity} onChange={e=>setCapacity(e.target.value)}/></label>}
      {(action.kind==='deploy'||action.kind==='assign')&&proxy&&!proxy.testCurrent&&
        <p className="proxy-warning">{t('proxies.reachableWarning')}</p>}
      {action.kind==='deploy'&&<p>{t('proxies.emptyDeployment')}</p>}
      {selection&&canSelect&&(action.kind!=='deploy'||proxy?.engineEligibility==='verified')&&<>
        {offline&&<p>{t('proxies.offlineHint')}</p>}
        {allowUnverified&&<p className="proxy-warning">{t('proxies.unverifiedLocalHint')}</p>}
        {sessions.isSuccess&&assignments.isSuccess&&!sessionRows.length&&<p>{t('proxies.noSessions')}</p>}
        <label>{t('proxies.searchSessions')}<input value={search} onChange={e=>setSearch(e.target.value)}/></label>
        {sessions.isLoading&&<p>{t('proxies.loading')}</p>}{sessions.isError&&<p role="alert">{t('proxies.requestFailed')}: {proxyErrorCode(sessions.error)}</p>}
        {assignments.isError&&<p role="alert">{t('proxies.requestFailed')}: {proxyErrorCode(assignments.error)}</p>}
        <div className="proxy-session-list">{sessionRows.filter(s=>`${s.name} ${s.id}`.toLowerCase().includes(search.toLowerCase())).map(s=><label key={s.id}>
          <input type={action.kind==='unassign'?'radio':'checkbox'} name={action.kind==='unassign'?'unassign-session':undefined} checked={ids.includes(s.id)} disabled={action.kind!=='unassign'&&!ids.includes(s.id)&&ids.length>=500} onChange={e=>setIds(current=>action.kind==='unassign'?[s.id]:e.target.checked?[...current,s.id]:current.filter(id=>id!==s.id))}/>
          <span>{s.name} · {t(`sessionStatus.${s.status}`)}</span><ProxyBadge proxy={s.proxy}/>
          {assignments.isSuccess&&bindingBySession.has(s.id)&&<span>{proxyInventory.find(p=>p.id===bindingBySession.get(s.id)?.proxyId)?.name??bindingBySession.get(s.id)?.proxyId}
            {' / '}{t(bindingBySession.get(s.id)?.runtimeActive?'proxies.runtimeActive':'proxies.runtimeUnconfirmed')}</span>}
        </label>)}</div>
        <p>{t('proxies.unknownAssignment')}</p>
        <p>{t('proxies.badgeHint')}</p>
        {netNew!==null&&<p>{t('proxies.estimatedNewSlots')}: {netNew} · {t('proxies.free')}: {action.kind==='deploy'&&validCapacity(capacity)?Number(capacity)-(proxy?.assignedCount??0):proxy?.freeCount??'—'}</p>}
        <p>{t('proxies.selected')}: {ids.length} / {action.kind==='unassign'?1:500}</p>
        {ids.length>0&&mutations&&<><label>{t('proxies.startPolicy')}<select value={start} onChange={e=>setStart(e.target.value as ProxyStartPolicy)}><option value="preserve">{t('proxies.preserve')}</option><option value="start">{t('proxies.start')}</option></select></label><p>{t('proxies.routeChangeWarning')}</p></>}
      </>}
      {action.kind==='delete'&&<><p>{t('proxies.deleteWarning')}</p><p>{t('proxies.estimatedAffected')}: {action.proxy.assignedCount}</p></>}
      </fieldset>
    </form>
  </Modal>;
}

type ProbeStage = 'tcp' | 'proxyTls' | 'auth' | 'tunnel' | 'tls' | 'internet';
type ProbeDisplay = {
  label: string;
  tone: 'pass' | 'partial' | 'warning' | 'fail';
  failedAt?: ProbeStage;
  hint?: string;
};

// Only infer stages established by the stored outcome. Older ambiguous codes stay unverified.
const probeDisplay: Record<string,ProbeDisplay> = {
  SUCCEEDED: {label:'working',tone:'pass'},
  RESTRICTED: {label:'restricted',tone:'partial',failedAt:'tunnel'},
  EGRESS_DENIED: {label:'restricted',tone:'partial',failedAt:'internet'},
  HTTP_ONLY: {label:'httpOnly',tone:'partial',failedAt:'tunnel',hint:'httpOnly'},
  AUTH: {label:'authRequired',tone:'warning',failedAt:'auth'},
  PROXY_CERTIFICATE: {label:'certificate',tone:'warning',failedAt:'proxyTls'},
  CERTIFICATE: {label:'certificate',tone:'warning',failedAt:'tls'},
  PROXY_TLS: {label:'tlsError',tone:'warning',failedAt:'proxyTls',hint:'tlsFailure'},
  DESTINATION_TLS: {label:'tlsError',tone:'warning',failedAt:'tls'},
  TLS: {label:'tlsError',tone:'warning'},
  PROXY_TLS_TIMEOUT: {label:'tlsTimeout',tone:'warning',failedAt:'proxyTls'},
  TLS_TIMEOUT: {label:'tlsTimeout',tone:'warning',failedAt:'tls'},
  TUNNEL_TIMEOUT: {label:'tunnelTimeout',tone:'warning',failedAt:'tunnel',hint:'tunnelTimeout'},
  TUNNEL_REFUSED: {label:'refused',tone:'warning',failedAt:'tunnel',hint:'tunnelRefused'},
  CONNECT_TIMEOUT: {label:'connectTimeout',tone:'fail',failedAt:'tcp'},
  OFFLINE: {label:'offline',tone:'fail',failedAt:'tcp'},
  CONNECT: {label:'connection',tone:'fail'},
  DNS: {label:'dns',tone:'fail'},
  CONFIG: {label:'invalid',tone:'fail'},
  PORT_BLOCKED: {label:'invalid',tone:'fail',hint:'portBlocked'},
  EGRESS_TIMEOUT: {label:'exitTimeout',tone:'fail',failedAt:'internet'},
  EGRESS: {label:'egress',tone:'fail',failedAt:'internet'},
  TIMEOUT: {label:'timeout',tone:'fail'},
};

function ProxyTestStatus({proxy,pending}:{proxy:SafeProxy;pending:boolean}) {
  const {t}=useTranslation();
  const code=proxy.lastTestStatus;
  if(pending || (!code && !proxy.lastTestAt)) {
    return <span className={'proxy-pill '+(pending?'pending':'idle')}>{t(pending?'proxies.testing':'proxies.untested')}</span>;
  }
  const display=code && Object.hasOwn(probeDisplay,code)?probeDisplay[code]:undefined;
  const expired=code==='SUCCEEDED' && proxy.testCurrent===false;
  const stages:ProbeStage[]=['tcp'];
  if(proxy.scheme==='https') stages.push('proxyTls');
  stages.push('auth','tunnel','tls','internet');
  const stop=code==='SUCCEEDED'?stages.length:display?.failedAt?stages.indexOf(display.failedAt):-1;
  function outcome(stage:ProbeStage,index:number) {
    if(stage===display?.failedAt) return t('proxies.state.FAILED');
    if(stage==='auth' && !proxy.authenticationConfigured) return t('proxies.none');
    if(index>=stop || (stage==='auth' && display?.failedAt==='tunnel')) return t('proxies.eligibility.unknown');
    return t('proxies.state.SUCCEEDED');
  }
  return <>
    <span className={'proxy-pill '+(expired?'partial':display?.tone??'fail')}>
      {expired?t('proxies.expired'):display?t('proxies.probe.'+display.label):t('proxies.state.FAILED')}
    </span>
    {proxy.connectionCurrent&&!proxy.testCurrent&&<small className="proxy-connected">{t('proxies.reachable')}</small>}
    {display?.hint&&<small className="proxy-reason">{t('proxies.'+display.hint)}</small>}
    <small>{proxy.lastExitIp&&<bdi>{proxy.lastExitIp} · </bdi>}{proxy.lastLatencyMs!=null&&proxy.lastLatencyMs+' ms'}{proxy.lastTestAt&&' · '+new Date(proxy.lastTestAt).toLocaleString()}</small>
    <details className="proxy-diagnostics">
      <summary>{t('proxies.probe.details')}</summary>
      <dl>{stages.map((stage,index)=><div key={stage}>
        <dt>{stage==='auth'?t('proxies.authentication'):t('proxies.probe.'+stage)}</dt>
        <dd>{outcome(stage,index)}</dd>
      </div>)}</dl>
      {proxy.destinations?.length ? <>
        <strong>{t('proxies.destinations')}</strong>
        <dl>{proxy.destinations.map(result=>{
          const detail='code' in result && Object.hasOwn(probeDisplay,result.code)?probeDisplay[result.code]:undefined;
          return <div key={result.host}>
            <dt dir="ltr">{result.host}</dt>
            <dd>{'httpStatus' in result?'HTTP '+result.httpStatus:detail?t('proxies.probe.'+detail.label):t('proxies.state.FAILED')} · {result.latencyMs} ms</dd>
          </div>;
        })}</dl>
      </>:null}
    </details>
  </>;
}
