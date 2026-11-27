import type { ProxyCapabilities, ProxyAssignment, SafeProxy, ProxyCreate, ProxyEdit, ProxyOperation, ProxyOperationDetail, ProxyDeleteReceipt, ProxyStartPolicy, ProxyTestResult } from '../types/proxy';

type Request = <T>(path: string, options?: RequestInit) => Promise<T>;
const base = '/admin/proxies';
const proxyPath = (id: string) => `${base}/${encodeURIComponent(id)}`;
const opPath = (id: string) => `/admin/proxy-operations/${encodeURIComponent(id)}`;
const json = (method: string, body: unknown, key?: string): RequestInit => ({method, body:JSON.stringify(body), ...(key ? {headers:{'Idempotency-Key':key}} : {})});
export function createProxyClient(request: Request) {
  return {
    capabilities: () => request<ProxyCapabilities>(`${base}/capabilities`),
    list: () => request<SafeProxy[]>(base),
    assignments: () => request<ProxyAssignment[]>(`${base}/assignments`),
    create: (input: ProxyCreate) => request<SafeProxy>(base,json('POST',input)),
    // Bound edits deliberately do not accept idempotency keys yet.
    edit: (id: string, input: ProxyEdit) => request<SafeProxy | ProxyOperation>(proxyPath(id),json('PATCH',input)),
    test: (id: string) => request<ProxyTestResult>(`${proxyPath(id)}/test`,{method:'POST'}),
    deploy: (id: string, capacity: number, existingSessionIds: string[], startPolicy: ProxyStartPolicy, key?: string) => request<SafeProxy | ProxyOperation>(`${proxyPath(id)}/deploy`,json('POST',{capacity,existingSessionIds,startPolicy},existingSessionIds.length ? key : undefined)),
    capacity: (id: string, capacity: number) => request<SafeProxy>(`${proxyPath(id)}/deployment`,json('PATCH',{capacity})),
    assign: (id: string, sessionIds: string[], startPolicy: ProxyStartPolicy, key?: string) => request<ProxyOperation>(`${proxyPath(id)}/assign-sessions`,json('POST',{sessionIds,startPolicy},key)),
    assignSession: (sessionId: string, proxyId: string | null, startPolicy: ProxyStartPolicy, key?: string) => request<ProxyOperation>(`/admin/sessions/${encodeURIComponent(sessionId)}/proxy`,json('PUT',{proxyId,startPolicy},key)),
    remove: (id: string) => request<ProxyDeleteReceipt>(proxyPath(id),{method:'DELETE'}),
    operation: (id: string, signal?: AbortSignal) => request<ProxyOperationDetail>(opPath(id), { signal }),
    retry: (id: string, sessionId: string, attempts: number) => request<{operationId: string; sessionId: string; requeued: boolean}>(`${opPath(id)}/sessions/${encodeURIComponent(sessionId)}/retry/${attempts}`,{method:'POST'}),
  };
}
