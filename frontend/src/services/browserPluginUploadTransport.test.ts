import { test } from 'node:test';
import assert from 'node:assert/strict';
import { uploadBrowserMultipart, validUploadProgress } from './browserPluginUploadTransport.ts';
const origin = 'https://example.test'; const url = new URL('/api/infra/browsers/plugins/install', origin);
function fake() {
  const sent = new Headers(); let payload: unknown;
  const xhr = { status: 202, responseURL: url.href, responseText: '{"id":"job"}', upload: {onprogress: null as ((event: {loaded: number;total: number;lengthComputable: boolean})=>void)|null},
    onload: null as (()=>void)|null, onerror: null as (()=>void)|null, onabort: null as (()=>void)|null, ontimeout: null as (()=>void)|null,
    open(method: string, target: string) {assert.equal(method,'POST'); assert.equal(target,url.href);},
    setRequestHeader(key: string,value: string) {sent.set(key,value);}, getResponseHeader(key: string) {return key === 'Retry-After' ? '1' : 'application/json';},
    send(body: unknown) {payload=body;}, abort() {xhr.onabort?.();} };
  const body = new FormData(); body.append('file',new File(['ZIP'],'signed.zip'));
  const headers = new Headers({'X-API-Key':'test-key','Idempotency-Key':'attempt','Content-Type':'do-not-copy','Content-Length':'123'});
  return {xhr, body, headers, sent, payload:()=>payload, factory:()=>xhr as unknown as XMLHttpRequest};
}
test('XHR submits one native multipart request and reports actual wire progress', async () => {
  const f=fake(); const events: unknown[]=[];
  const result=uploadBrowserMultipart(url,origin,f.body,f.headers,{onProgress:e=>events.push(e)},f.factory);
  assert.equal(f.payload(),f.body); assert.equal(f.sent.get('X-API-Key'),'test-key'); assert.equal(f.sent.get('Idempotency-Key'),'attempt');
  assert.equal(f.sent.has('Content-Type'),false); assert.equal(f.sent.has('Content-Length'),false);
  f.xhr.upload.onprogress?.({loaded:25,total:100,lengthComputable:true}); f.xhr.upload.onprogress?.({loaded:50,total:0,lengthComputable:false});
  f.xhr.onload?.(); const response=await result; assert.deepEqual(events,[{loaded:25,total:100},{loaded:50}]);
  assert.deepEqual(await response.json(),{id:'job'}); assert.equal(response.status,202); assert.equal(response.headers.get('Retry-After'),'1');
  assert.equal(f.xhr.upload.onprogress,null);
});
test('HTTP 503 preserves machine-readable body and retry header', async () => {
  const f=fake(); f.xhr.status=503; f.xhr.responseText='{"code":"UPLOAD_ADMISSION_FULL"}';
  const p=uploadBrowserMultipart(url,origin,f.body,f.headers,{},f.factory); f.xhr.onload?.();
  const res=await p; assert.equal(res.status,503); assert.equal(res.headers.get('Retry-After'),'1'); assert.deepEqual(await res.json(),{code:'UPLOAD_ADMISSION_FULL'});
});
test('abort, network failure, and unexpected response URL reject without retry', async () => {
  const f=fake(); const c=new AbortController(); const p=uploadBrowserMultipart(url,origin,f.body,f.headers,{signal:c.signal},f.factory); c.abort(); await assert.rejects(p,{name:'AbortError'});
  const g=fake(); const q=uploadBrowserMultipart(url,origin,g.body,g.headers,{},g.factory); g.xhr.onerror?.(); await assert.rejects(q,/UPLOAD_NETWORK_ERROR/);
  const h=fake(); const t=uploadBrowserMultipart(url,origin,h.body,h.headers,{},h.factory); h.xhr.responseURL='https://elsewhere.test/other'; h.xhr.onload?.(); await assert.rejects(t,/UPLOAD_UNEXPECTED_RESPONSE_URL/);
  await assert.rejects(uploadBrowserMultipart(url,origin,h.body,h.headers,{signal:c.signal},h.factory),{name:'AbortError'});
});
test('refuses noncanonical or cross-origin URL before opening XHR; validates progress', async () => {
  const f=fake(); const never=()=>{throw new Error('must not open');};
  for(const invalid of [new URL('/api/other',origin),new URL('/api/infra/browsers/plugins/install','https://evil.test'),new URL(url.href+'?x=1')])
    await assert.rejects(uploadBrowserMultipart(invalid,origin,f.body,f.headers,{},never),/UPLOAD_ENDPOINT_INVALID/);
  assert.equal(validUploadProgress(-1,100),undefined); assert.equal(validUploadProgress(101,100),undefined); assert.equal(validUploadProgress(1,0),undefined);
  assert.deepEqual(validUploadProgress(100,100),{loaded:100,total:100});
});
