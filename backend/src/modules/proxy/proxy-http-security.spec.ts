import { ProxyReconfigurationService } from './proxy-reconfiguration.service';
import { ProxyOperationService } from './proxy-operation.service';
import { ConflictException, INestApplication, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { AddressInfo } from 'node:net';
import { applyGlobalValidation } from '../../config/app-validation';
import { computeFeatureFlags } from '../../config/feature-flags';
import { AuthorizationService } from '../access-control/authorization.service';
import { SessionTenantAccessService } from '../access-control/session-tenant-access.service';
import { AuditService } from '../audit/audit.service';
import { ApiKeyAuthenticator } from '../auth/authentication/api-key-authenticator.service';
import { ApiKeyRole } from '../auth/auth.levels.constants';
import { ApiKeyGuard } from '../auth/guards/api-key.guard';
import { PrincipalResolver } from '../auth/principals/principal-resolver.service';
import { ProxyDeploymentService } from './proxy-deployment.service';
import { ProxyController } from './proxy.controller';
import { ProxyRegistryService } from './proxy-registry.service';
import { ProxyTestService } from './proxy-test.service';
import { ProxyAuditService } from './proxy-audit.service';
import { ProxyFeatureGate } from './proxy-feature-gate';
import { ProxyReconcilerService } from './proxy-reconciler.service';

const id = '0a941dac-a965-45e7-b318-74ae8be134f0';
const id2 = '0a941dac-a965-45e7-b318-74ae8be134f1';
const valid = { name: 'fixture', scheme: 'http', host: 'proxy.example', port: 8080, authMethod: 'none' };
const routes: ReadonlyArray<readonly [string, string, unknown?]> = [
  ['GET', 'proxies'], ['GET', 'proxies/assignments'], ['POST', 'proxies', valid], ['PATCH', `proxies/${id}`, { name: 'updated' }],
  ['POST', `proxies/${id}/test`], ['POST', `proxies/${id}/deploy`, { capacity: 3 }],
  ['PATCH', `proxies/${id}/deployment`, { capacity: 3 }],
  ['POST', `proxies/${id}/assign-sessions`, { sessionIds: [id2] }],
  ['PUT', `sessions/${id}/proxy`, { proxyId: null }],
  ['DELETE', `proxies/${id}`], ['GET', `proxy-operations/${id}`],
  ['POST', `proxy-operations/${id}/sessions/${id2}/retry/5`],
] as const;

// Real HTTP pipeline and real authorization policy/guard, with credential persistence mocked.
// Does not require a real DB or run a browser. Module graph is covered separately by full build.
describe('proxy administration HTTP security', () => {
  let app: INestApplication;
  let base: string;
  let enabled = false;
  const deployment = { deploy: jest.fn(), setCapacity: jest.fn() };
  const reconfiguration = { deleteProxy: jest.fn(), assign: jest.fn(), updateBoundRoute: jest.fn() };
  const registry = {list:jest.fn().mockResolvedValue([]),listAssignments:jest.fn().mockResolvedValue([{sessionId:id2,proxyId:id}]),update:jest.fn()};
  const reconciliation = { tick: jest.fn().mockResolvedValue(undefined), requestRetry: jest.fn().mockResolvedValue({operationId:id,sessionId:id2,requeued:true}) };
  const auditProxy = { record: jest.fn().mockResolvedValue(undefined) };
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [ProxyController],
      providers: [ProxyFeatureGate, {provide:ProxyReconfigurationService,useValue:reconfiguration}, {provide:ProxyOperationService,useValue:{}}, { provide: ProxyRegistryService, useValue: registry },
        { provide: ProxyReconcilerService, useValue: reconciliation },
        { provide: ProxyTestService, useValue: {} }, { provide: ProxyAuditService, useValue: auditProxy }, { provide: ProxyDeploymentService, useValue: deployment }, { provide: ConfigService, useValue: {
        get: (key: string) => key === 'features' ? computeFeatureFlags(enabled ? {
          PROXY_REGISTRY_ENABLED: 'true', PROXY_MUTATIONS_ENABLED: 'true', PROXY_ALLOCATION_ENABLED: 'true',
        } : {}) : undefined,
      } }],
    }).compile();
    app = module.createNestApplication({ logger: false });
    const auth = { validateApiKey: async (token: string) => {
      const role = token === 'scoped' ? ApiKeyRole.ADMIN : token;
      if (!Object.values(ApiKeyRole).includes(role as ApiKeyRole)) throw new UnauthorizedException();
      return { id, name: 'fixture', role, allowedSessions: token === 'scoped' ? [id] : null };
    } } as unknown as ApiKeyAuthenticator;
    const tenant = { assertSessionAccess: jest.fn(), assertHistoricalSessionAccess: jest.fn() } as unknown as SessionTenantAccessService;
    const audit = { logWarn: jest.fn().mockResolvedValue(null) } as unknown as AuditService;
    app.useGlobalGuards(new ApiKeyGuard(auth, new AuthorizationService(tenant), new Reflector(), module.get(ConfigService), audit, new PrincipalResolver()));
    applyGlobalValidation(app);
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/admin/`;
  });
  afterAll(async () => { await app?.close(); });

  async function send(method: string, path: string, body?: unknown, token?: string) {
    return fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { 'x-api-key': token } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }

  it.each(routes.map(([method, path, body]) => [method, path, body] as const))('%s %s requires unscoped Admin and remains disabled', async (method, path, body) => {
    for (const token of [ApiKeyRole.OPERATOR, ApiKeyRole.VIEWER, ApiKeyRole.TEAM_LEADER, ApiKeyRole.AGENT, 'scoped']) {
      expect((await send(method, path, body, token)).status).toBe(403);
    }
    expect((await send(method, path, body)).status).toBe(401);
    expect((await send(method, path, body, 'bad-key')).status).toBe(401);
    const response = await send(method, path, body, ApiKeyRole.ADMIN);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'PROXY_FEATURE_DISABLED' });
  });

  it('reports capabilities to unscoped Admin without opening any mutation', async () => {
    for (const token of [ApiKeyRole.OPERATOR, ApiKeyRole.VIEWER, ApiKeyRole.TEAM_LEADER, ApiKeyRole.AGENT, 'scoped']) {
      expect((await send('GET', 'proxies/capabilities', undefined, token)).status).toBe(403);
    }
    expect((await send('GET', 'proxies/capabilities')).status).toBe(401);
    expect(await (await send('GET', 'proxies/capabilities', undefined, ApiKeyRole.ADMIN)).json()).toEqual({registryEnabled:false, mutationsEnabled:false, retryEnabled:false});
    enabled = true;
    try {
      expect(await (await send('GET', 'proxies/capabilities', undefined, ApiKeyRole.ADMIN)).json()).toEqual({registryEnabled:true, mutationsEnabled:false, retryEnabled:true});
      expect(await (await send('GET', 'proxies/assignments', undefined, ApiKeyRole.ADMIN)).json()).toEqual([{sessionId:id2,proxyId:id}]);
    } finally { enabled = false; }
  });

  it('cannot activate unfinished endpoints even if boot validation was bypassed', async () => {
    enabled = true;
    try {
      const list = await send('GET', 'proxies', undefined, ApiKeyRole.ADMIN);
      expect(list.status).toBe(200);
      expect(await list.json()).toEqual([]);
      const response = await send('POST', `proxies/${id}/assign-sessions`, {sessionIds:[id2]}, ApiKeyRole.ADMIN);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: 'PROXY_PHASE_NOT_READY' });
      reconfiguration.deleteProxy.mockImplementationOnce((_id,_actor,authorize) => authorize());
      const deletion = await send('DELETE', `proxies/${id}`, undefined, ApiKeyRole.ADMIN);
      expect(deletion.status).toBe(503);
      expect(await deletion.json()).toMatchObject({ code: 'PROXY_PHASE_NOT_READY' });
      expect(reconfiguration.deleteProxy).toHaveBeenCalled();
    } finally { enabled = false; }
  });

  it('allows a registry-enabled Admin to retry an existing job without opening new mutations', async () => {
    enabled = true;
    try {
      const response = await send('POST', `proxy-operations/${id}/sessions/${id2}/retry/5`, undefined, ApiKeyRole.ADMIN);
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({operationId:id,sessionId:id2,requeued:true});
      expect(reconciliation.requestRetry).toHaveBeenCalledWith(id,id2,5,expect.objectContaining({id}));
    } finally { enabled = false; }
  });

  it('returns a stable 202 receipt and wakes the worker only for a new pending deletion', async () => {
    enabled = true;
    auditProxy.record.mockClear();
    reconciliation.tick.mockClear();
    const gate = app.get(ProxyFeatureGate);
    const allowInFixture = jest.spyOn(gate,'requireMutations').mockImplementation(() => gate.requireRegistry());
    const responseDto = {id:id2,status:'ACCEPTED',affectedCount:3};
    reconfiguration.deleteProxy.mockResolvedValueOnce({response:responseDto,replayed:false})
      .mockResolvedValueOnce({response:{...responseDto,status:'COMPLETED'},replayed:true});
    try {
      for (let call = 0; call < 2; call++) {
        const response = await send('DELETE', `proxies/${id}`, undefined, ApiKeyRole.ADMIN);
        expect(response.status).toBe(202);
        expect(await response.json()).toEqual({operationId:id2,affectedCount:3,status:'accepted'});
      }
      expect(reconfiguration.deleteProxy).toHaveBeenCalledWith(id,id,expect.any(Function));
      expect(reconciliation.tick).toHaveBeenCalledTimes(1);
      expect(auditProxy.record.mock.calls.map(call => call[0])).toEqual(['accepted']);
    } finally {
      allowInFixture.mockRestore();
      enabled = false;
    }
  });

  it('dispatches authorized empty deployment and capacity changes and audits only real commits', async () => {
    enabled = true;
    const responseDto = { id, status: 'DEPLOYED', capacity: 3, assignedCount: 0, freeCount: 3, affectedCount: 0 };
    deployment.deploy.mockResolvedValueOnce({ response: responseDto, changed: true }).mockResolvedValueOnce({ response: responseDto, changed: false });
    deployment.setCapacity.mockResolvedValueOnce({ response: { ...responseDto, capacity: 5, freeCount: 5 }, changed: true });
    auditProxy.record.mockClear();
    try {
      for (let n = 0; n < 2; n++) {
        const response = await send('POST', `proxies/${id}/deploy`, { capacity: 3 }, ApiKeyRole.ADMIN);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(responseDto);
      }
      const response = await send('PATCH', `proxies/${id}/deployment`, { capacity: 5 }, ApiKeyRole.ADMIN);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ capacity: 5, freeCount: 5 });
      expect(auditProxy.record.mock.calls.map(call => call[0])).toEqual(['deployed', 'updated']);
      expect(deployment.deploy).toHaveBeenCalledWith(id, expect.objectContaining({ capacity: 3 }));
    } finally { enabled = false; }
  });

  it('selected deploy uses atomic assignment only after mutation gate and returns 202',async()=>{
    enabled = true;
    const gate=app.get(ProxyFeatureGate);
    const result={id:id2,status:'ACCEPTED',affectedCount:1};
    reconfiguration.assign.mockClear().mockResolvedValue({response:result,replayed:false});
    reconciliation.tick.mockClear(); auditProxy.record.mockClear(); deployment.deploy.mockClear();
    try {
      const input={capacity:3,existingSessionIds:[id2],startPolicy:'preserve'};
      expect((await send('POST',`proxies/${id}/deploy`,input,ApiKeyRole.ADMIN)).status).toBe(503);
      expect(reconfiguration.assign).not.toHaveBeenCalled();
      const allow=jest.spyOn(gate,'requireMutations').mockImplementation(()=>gate.requireRegistry());
      try {
        const response=await send('POST',`proxies/${id}/deploy`,input,ApiKeyRole.ADMIN);
        expect(response.status).toBe(202);expect(await response.json()).toEqual(result);
        expect(reconfiguration.assign).toHaveBeenCalledWith(expect.objectContaining({scope:'deploy',proxyId:id,sessionIds:[id2],capacity:3}));
        expect(deployment.deploy).not.toHaveBeenCalled();expect(reconciliation.tick).toHaveBeenCalledTimes(1);
      } finally {allow.mockRestore();}
    } finally {enabled=false;}
  });

  it('bound route edit respects mutation gate and returns 202 only for the durable operation',async()=>{
    enabled=true;
    const gate=app.get(ProxyFeatureGate);
    const result={id:id2,status:'ACCEPTED',affectedCount:1};
    registry.update.mockRejectedValue(new ConflictException({code:'RECONCILIATION_NOT_ENABLED'}));
    reconfiguration.updateBoundRoute.mockClear().mockResolvedValue({response:result,replayed:false});
    try {
      expect((await send('PATCH',`proxies/${id}`,{host:'new.example'},ApiKeyRole.ADMIN)).status).toBe(503);
      expect(reconfiguration.updateBoundRoute).not.toHaveBeenCalled();
      const allow=jest.spyOn(gate,'requireMutations').mockImplementation(()=>gate.requireRegistry());
      try {
        const response=await send('PATCH',`proxies/${id}`,{host:'new.example'},ApiKeyRole.ADMIN);
        expect(response.status).toBe(202);expect(await response.json()).toEqual(result);
        expect(reconfiguration.updateBoundRoute).toHaveBeenCalledWith(id,expect.objectContaining({host:'new.example'}),id);
        const rejected=await fetch(base+`proxies/${id}`,{method:'PATCH',headers:{'content-type':'application/json','x-api-key':ApiKeyRole.ADMIN,'idempotency-key':'edit-fixture'},body:JSON.stringify({host:'new.example'})});
        expect(rejected.status).toBe(400);expect(await rejected.json()).toMatchObject({code:'PROXY_EDIT_IDEMPOTENCY_UNSUPPORTED'});
      } finally {allow.mockRestore();}
    } finally {enabled=false;registry.update.mockReset();}
  });

  it.each([
    ['POST', 'proxies', { ...valid, capacity: 10 }],
    ['POST', 'proxies', { ...valid, scheme: 'ftp' }],
    ['POST', 'proxies', { ...valid, port: '8080' }],
    ['POST', 'proxies', { ...valid, port: true }],
    ['POST', 'proxies', { ...valid, port: 65536 }],
    ['POST', 'proxies', { ...valid, host: 'http://user:password@proxy.example' }],
    ['POST', 'proxies', { ...valid, authMethod: 'username-password', username: 'u' }],
    ['POST', 'proxies', { ...valid, password: 'write-only-fixture' }],
    ['PATCH', `proxies/${id}`, { secretAction: 'none' }],
    ['PATCH', `proxies/${id}`, { password: 'write-only-fixture' }],
    ['PATCH', `proxies/${id}`, {}],
    ['PATCH', `proxies/${id}`, { name: null }],
    ['POST', `proxies/${id}/deploy`, { capacity: 0 }],
    ['POST', `proxies/${id}/deploy`, { capacity: '3' }],
    ['PATCH', `proxies/${id}/deployment`, { capacity: 2147483648 }],
    ['POST', `proxies/${id}/deploy`, { capacity: 3, existingSessionIds: null }],
    ['POST', `proxies/${id}/deploy`, { capacity: 3, existingSessionIds: [id, id.toUpperCase()] }],
    ['POST', `proxies/${id}/assign-sessions`, { sessionIds: [] }],
    ['PUT', `sessions/${id}/proxy`, {}],
    ['PUT', `sessions/${id}/proxy`, { proxyId: 'not-a-uuid' }],
    ['PUT', `sessions/${id}/proxy`, { proxyId: null, startPolicy: 'maybe' }],
    ['DELETE', 'proxies/not-a-uuid', undefined],
  ] as const)('rejects invalid request %s %s', async (method, path, body) => {
    const response = await send(method, path, body, ApiKeyRole.ADMIN);
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain('write-only-fixture');
  });
});
