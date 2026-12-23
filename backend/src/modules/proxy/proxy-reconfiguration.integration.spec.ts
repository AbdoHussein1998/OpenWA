import { ProxyTestService } from './proxy-test.service';
import * as transport from './proxy-probe.transport';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { Proxy } from './entities/proxy.entity';
import { ProxyOperation } from './entities/proxy-operation.entity';
import { ProxyReconfigurationJob } from './entities/proxy-reconfiguration-job.entity';
import { SessionRuntimeAttempt } from './entities/session-runtime-attempt.entity';
import { Session } from '../session/entities/session.entity';
import { ProxyRegistryService } from './proxy-registry.service';
import { ProxySecretService } from './proxy-secret.service';
import { ProxyReconfigurationService, type AssignmentCommand } from './proxy-reconfiguration.service';
import { ProxyAllocationContextService } from './proxy-allocation-context.service';
import { ProxyDeploymentService } from './proxy-deployment.service';
import { ProxyOperationService } from './proxy-operation.service';
import { ProxyJobStoreService } from './proxy-job-store.service';
import { ProxyResolverService } from './proxy-resolver.service';
import { AddManagedProxyFoundation1789614000000 } from '../../database/migrations/1789614000000-AddManagedProxyFoundation';
import { AddSessionRuntimeAttempts1789617600000 } from '../../database/migrations/1789617600000-AddSessionRuntimeAttempts';

describe('proxy reconfiguration / migrated SQLite (fixture compatibility)',()=>{
  let ds:DataSource, registry:ProxyRegistryService, service:ProxyReconfigurationService, deployment:ProxyDeploymentService;
  let operations:ProxyOperationService, jobs:ProxyJobStoreService;
  const context={reserve:jest.fn(()=>()=>{}),capture:jest.fn(()=>({support:()=> 'verified'})),assertCurrent:jest.fn()};
  beforeEach(async()=>{
    ds=await new DataSource({type:'better-sqlite3',database:':memory:',entities:[Session,Proxy,ProxyOperation,ProxyReconfigurationJob,SessionRuntimeAttempt],synchronize:false}).initialize();
    await ds.query(`CREATE TABLE sessions (id varchar PRIMARY KEY NOT NULL,name text UNIQUE NOT NULL,"ownerTeamLeaderId" varchar,
      status text NOT NULL DEFAULT 'created',phone text,"targetPhone" text,"pushName" text,config text DEFAULT '{}',"proxyUrl" text,"proxyType" text,
      "connectedAt" text,"lastActiveAt" text,"nodeId" text,"claimedAt" text,"nodeUrl" text,"leaseExpiresAt" text,
      "createdAt" datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,"updatedAt" datetime NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    await ds.transaction(manager=>new AddManagedProxyFoundation1789614000000().up(manager.queryRunner!));
    await ds.transaction(manager=>new AddSessionRuntimeAttempts1789617600000().up(manager.queryRunner!));
    registry=new ProxyRegistryService(ds,new ProxySecretService(new ConfigService({PROXY_SECRET_ACTIVE_KEY_ID:'fixture',PROXY_SECRET_KEYS_JSON:JSON.stringify({fixture:Buffer.alloc(32,7).toString('base64')})})));
    service=new ProxyReconfigurationService(ds,registry,context as unknown as ProxyAllocationContextService);
    deployment=new ProxyDeploymentService(ds,registry); operations=new ProxyOperationService(ds); jobs=new ProxyJobStoreService(ds);
  });
  afterEach(async()=>{jest.restoreAllMocks();if(ds?.isInitialized)await ds.destroy();});
  async function proxy(capacity=2){const p=await registry.create({name:'fixture',scheme:'http',host:'proxy.example',port:8080,authMethod:'none'});await ds.getRepository(Proxy).update(p.id,{lastTestStatus:'SUCCEEDED',lastTestAt:new Date()}); await deployment.deploy(p.id,{capacity});return p.id;}
  async function session(proxyId:string|null=null,intent='UNSPECIFIED'){
    const id=randomUUID();await ds.query(`INSERT INTO sessions(id,name,status,phone,"assignedProxyId","lifecycleIntent","nodeId","leaseExpiresAt") VALUES (?,?,?,?,?,?,?,?)`,[id,id,'ready','123',proxyId,intent,'owner',new Date(Date.now()+600000).toISOString()]);return id;
  }
  const command=(proxyId:string|null,sessionIds:string[],extra:Partial<AssignmentCommand>={}):AssignmentCommand=>({actorId:'admin',scope:sessionIds.length===1?'single':'bulk',proxyId,sessionIds,...extra});
  it('adds, tests, deploys, assigns and tracks while rejecting stale tests and bound deletion', async()=>{
    const p = await registry.create({name:'fixture',scheme:'http',host:'proxy.example',port:8080,authMethod:'none'});
    const tests = new ProxyTestService(ds,registry,new ConfigService({PROXY_TEST_EGRESS_URL:'https://egress.example/ip',PROXY_TEST_ALLOWED_PORTS:'8080'}));
    jest.spyOn(transport,'probeProxy').mockResolvedValue({ok:true,ip:'1.1.1.1',latencyMs:25});
    await expect(deployment.deploy(p.id,{capacity:1})).rejects.toMatchObject({response:{code:'PROXY_TEST_REQUIRED'}});
    await tests.test(p.id,'admin');
    await deployment.deploy(p.id,{capacity:1});
    const id = await session(null,'RUN');
    const request = command(p.id,[id]);
    await ds.getRepository(Proxy).update(p.id,{lastTestAt:new Date(1)});
    await expect(service.assign(request)).rejects.toMatchObject({response:{code:'PROXY_TEST_REQUIRED'}});
    await ds.getRepository(Proxy).update(p.id,{lastTestAt:new Date()});
    const result = await service.assign(request);
    expect(await operations.get(result.response.id)).toMatchObject({sessions:[{sessionId:id,status:'PENDING'}]});
    await expect(service.deleteProxy(p.id,'admin',()=>{throw new Error('blocked');})).rejects.toThrow();
    expect(await registry.load(ds.manager,p.id)).toMatchObject({status:'DEPLOYED'});
  });
  it('commits versions and jobs with the assignment, and exposes only safe operation data',async()=>{
    const p=await proxy(),id=await session(null,'RUN');const result=await service.assign(command(p,[id]));
    expect(result.response).toMatchObject({status:'ACCEPTED',pendingCount:1});
    expect(await ds.getRepository(Session).findOneByOrFail({id})).toMatchObject({id,phone:'123',status:'ready',assignedProxyId:p,proxyConfigVersion:1,lifecycleGeneration:1});
    expect(await operations.get(result.response.id)).toMatchObject({sessions:[{sessionId:id,status:'PENDING',retirementPending:true}]});
    expect(await ds.getRepository(ProxyReconfigurationJob).findOneByOrFail({operationId:result.response.id})).toMatchObject({action:'RESTART_IF_RUNNING',retirementRequired:true});
  });
  it('rejects oversubscription and does not change any selected session',async()=>{
    const p=await proxy(1),a=await session(),b=await session();await expect(service.assign(command(p,[a,b]))).rejects.toMatchObject({response:{code:'PROXY_FULL'}});
    expect(await ds.getRepository(Session).countBy({assignedProxyId:p})).toBe(0);expect(await ds.getRepository(ProxyOperation).count()).toBe(0);
  });
  it('replays canonical request and rejects overlapping retirement and changed hash',async()=>{
    const p=await proxy(),a=await session(),b=await session();const req=command(p,[a,b],{idempotencyKey:'fixture'});const result=await service.assign(req);
    expect(await service.assign({...req,sessionIds:[b,a]})).toMatchObject({replayed:true,response:{id:result.response.id}});
    await expect(service.assign({...req,startPolicy:'start'})).rejects.toMatchObject({response:{code:'PROXY_IDEMPOTENCY_CONFLICT'}});
    await expect(service.assign(command(null,[a]))).rejects.toMatchObject({response:{code:'LIFECYCLE_BUSY'}});
  });
  it('rejects a stale lease and keeps retirement pending after retry',async()=>{
    const p=await proxy(),id=await session();const result=await service.assign(command(p,[id]));const job=await ds.getRepository(ProxyReconfigurationJob).findOneByOrFail({operationId:result.response.id});
    expect(await jobs.claim(job.id,'other')).toBeNull();const lease=await jobs.claim(job.id,'owner');expect(lease).not.toBeNull();
    await expect(jobs.retry({...lease!,token:'wrong'},'CONNECT')).rejects.toMatchObject({response:{code:'PROXY_JOB_LEASE_LOST'}});
    await jobs.retry(lease!,'secret-fixture');expect(await ds.getRepository(ProxyReconfigurationJob).findOneByOrFail({id:job.id})).toMatchObject({status:'PENDING',lastErrorCode:'UNKNOWN_PROXY_ERROR',retirementRequired:true,retirementVerifiedAt:null});
  });

  it('pins the exact live STOP attempt across retries and commits only its current proof', async () => {
    const target = await proxy();
    const id = await session();
    await ds.getRepository(Session).update(id, { everStarted: true });
    const result = await service.assign(command(target, [id]));
    const repo = ds.getRepository(ProxyReconfigurationJob);
    const job = await repo.findOneByOrFail({ operationId: result.response.id });
    const attempt = `baileys:${randomUUID()}`;
    const wrongAttempt = `baileys:${randomUUID()}`;
    expect((await jobs.due('owner', 1)).map(row => row.id)).toEqual([job.id]);
    const first = (await jobs.claim(job.id, 'owner'))!;
    await expect(jobs.completeLiveStop(first, id, attempt)).rejects.toMatchObject({
      response: { code: 'RETIREMENT_UNVERIFIED' },
    });
    await jobs.bindLiveStop(first, id, attempt);
    await expect(jobs.bindLiveStop(first, id, wrongAttempt)).rejects.toMatchObject({
      response: { code: 'RETIREMENT_UNVERIFIED' },
    });
    await jobs.retry(first, 'RETIREMENT_UNVERIFIED');
    expect(await repo.findOneByOrFail({ id: job.id })).toMatchObject({
      retirementAttemptId: attempt, retirementOwnerId: 'owner', retirementVerifiedAt: null,
    });
    expect(await ds.getRepository(Session).findOneByOrFail({ id })).toMatchObject({ status: 'ready' });

    await repo.update(job.id, { nextAttemptAt: new Date(0) });
    const second = (await jobs.claim(job.id, 'owner'))!;
    await expect(jobs.completeLiveStop(first, id, attempt)).rejects.toMatchObject({
      response: { code: 'PROXY_JOB_LEASE_LOST' },
    });
    await jobs.bindLiveStop(second, id, attempt);
    await expect(jobs.completeLiveStop(second, id, attempt)).resolves.toEqual({
      operationId: result.response.id, proxyId: target, sessionId: id,
    });
    expect(await ds.getRepository(Session).findOneByOrFail({ id })).toMatchObject({
      id, phone: '123', assignedProxyId: target, status: 'disconnected', lifecycleIntent: 'STOP',
    });
    expect(await operations.get(result.response.id)).toMatchObject({
      status: 'COMPLETED', sessions: [{ sessionId: id, status: 'SUCCEEDED', retirementPending: false }],
    });
  });

  it('rejects live STOP completion after the durable session generation changes', async () => {
    const target = await proxy();
    const id = await session();
    const sessions = ds.getRepository(Session);
    await sessions.update(id, { everStarted: true });
    const result = await service.assign(command(target, [id]));
    const repo = ds.getRepository(ProxyReconfigurationJob);
    const job = await repo.findOneByOrFail({ operationId: result.response.id });
    const lease = (await jobs.claim(job.id, 'owner'))!;
    const attempt = `baileys:${randomUUID()}`;
    await jobs.bindLiveStop(lease, id, attempt);
    await sessions.increment({ id }, 'lifecycleGeneration', 1);
    await expect(jobs.completeLiveStop(lease, id, attempt)).rejects.toMatchObject({
      response: { code: 'PROXY_JOB_LEASE_LOST' },
    });
    expect(await repo.findOneByOrFail({ id: job.id })).toMatchObject({
      retirementAttemptId: attempt, retirementVerifiedAt: null,
    });
    expect(await sessions.findOneByOrFail({ id })).toMatchObject({ status: 'ready' });
  });

  it('visits every deferred row once across bounded polls even if the first page remains due', async () => {
    const target = await proxy(30);
    const ids: string[] = [];
    for (let index = 0; index < 30; index++) ids.push(await session());
    await service.assign(command(target, ids));
    const first = await jobs.due('owner');
    expect(first).toHaveLength(25);
    const next = await jobs.due('owner', 25, first[24].id);
    expect(next).toHaveLength(5);
    expect([...first, ...next].map(row => row.sessionId).sort()).toEqual(ids.sort());
  });

  it('keeps restart jobs out of the bounded STOP batch without a runtime ledger', async () => {
    const target = await proxy(3);
    const running = await session(null, 'RUN');
    const starting = await session();
    const stopped = await session();
    await service.assign(command(target, [running]));
    await service.assign(command(target, [starting], { startPolicy: 'start' }));
    await service.assign(command(target, [stopped]));
    const due = await jobs.due('owner', 3);
    expect(due.map(job => job.sessionId)).toEqual([stopped]);
    expect(await ds.getRepository(ProxyReconfigurationJob).countBy({status:'PENDING', attempts:0})).toBe(3);
  });

  it.each([
    [null, 'http://proxy.example:8080'],
    ['http://proxy.example:8080', null],
    ['http://proxy.example:8080', 'http://proxy.example:9090'],
  ] as const)('rejects a stale route between resolution and launch (%s to %s)', async (before, after) => {
    const id = await session();
    const sessions = ds.getRepository(Session);
    await sessions.update(id, { everStarted: false, proxyUrl: before });
    const resolver = new ProxyResolverService(ds, registry, context as unknown as ProxyAllocationContextService);
    const route = await resolver.resolve(id);
    await sessions.update(id, { proxyUrl: after });
    await expect(resolver.recordLaunchAdmission(route, 'owner')).rejects.toThrow('PROXY_ROUTE_ATTEMPT_RETIRED');
    expect((await sessions.findOneByOrFail({ id })).everStarted).toBe(false);
    await expect(resolver.recordLaunchAdmission(await resolver.resolve(id), 'owner')).resolves.toBe(true);
  });

  it('distinguishes the first recorded launch from later and historical launches', async () => {
    const newId = await session();
    const historicalId = await session();
    const sessions = ds.getRepository(Session);
    await sessions.update(newId, { everStarted: false });
    const resolver = new ProxyResolverService(ds, registry, context as unknown as ProxyAllocationContextService);
    const newRoute = await resolver.resolve(newId);
    await expect(resolver.recordLaunchAdmission(newRoute, 'owner')).resolves.toBe(true);
    await expect(resolver.recordLaunchAdmission(newRoute, 'owner')).resolves.toBe(false);
    await expect(resolver.recordLaunchAdmission(await resolver.resolve(historicalId), 'owner')).resolves.toBe(false);
    expect(await sessions.findOneByOrFail({ id: newId })).toMatchObject({ everStarted: true });
  });

  it.each(['baileys', 'managed-cdp', 'chromium-direct'])('admits explicit Start after exact %s retirement and keeps the intended route and identity', async runtime => {
    const target = await proxy();
    const id = await session();
    const sessions = ds.getRepository(Session);
    await sessions.update(id, { everStarted: true });
    const result = await service.assign(command(target, [id]));
    const { id: jobId } = await ds.getRepository(ProxyReconfigurationJob).findOneByOrFail({
      operationId: result.response.id,
    });
    const resolver = new ProxyResolverService(ds, registry, context as unknown as ProxyAllocationContextService);
    await expect(resolver.prepareUserStart(id, 'owner')).rejects.toThrow('PROXY_ROUTE_ATTEMPT_RETIRED');
    const lease = (await jobs.claim(jobId, 'owner'))!;
    const attempt = `${runtime}:${randomUUID()}`;
    await jobs.bindLiveStop(lease, id, attempt);
    await jobs.completeLiveStop(lease, id, attempt);
    await expect(resolver.resolve(id)).rejects.toMatchObject({ response: { code: 'PROXY_STOP_INTENT' } });
    await expect(resolver.prepareUserStart(id, 'foreign')).rejects.toThrow('PROXY_ROUTE_ATTEMPT_RETIRED');

    const persistedJobs = ds.getRepository(ProxyReconfigurationJob);
    await persistedJobs.update(jobId, { status: 'RUNNING' });
    await expect(resolver.prepareUserStart(id, 'owner')).rejects.toThrow('PROXY_ROUTE_ATTEMPT_RETIRED');
    await persistedJobs.update(jobId, { status: 'SUCCEEDED' });

    context.capture.mockReturnValueOnce({ support: () => 'unknown' });
    await expect(resolver.prepareUserStart(id, 'owner')).rejects.toMatchObject({
      response: { code: 'PROXY_RUNTIME_EVIDENCE_REQUIRED' },
    });
    expect(await sessions.findOneByOrFail({ id })).toMatchObject({ lifecycleIntent: 'STOP', lifecycleGeneration: 1 });

    await Promise.all([resolver.prepareUserStart(id, 'owner'), resolver.prepareUserStart(id, 'owner')]);
    expect(await resolver.resolve(id)).toMatchObject({
      sessionId: id, source: 'managed', proxyId: target, lifecycleIntent: 'RUN', lifecycleGeneration: 2,
      proxyConfigVersion: 1,
    });
    expect(await sessions.findOneByOrFail({ id })).toMatchObject({ status: 'disconnected', phone: '123' });

    await sessions.update(id, { lifecycleIntent: 'STOP' });
    await expect(resolver.prepareUserStart(id, 'owner')).rejects.toThrow('PROXY_ROUTE_ATTEMPT_RETIRED');
  });

  it('preserves the never-admitted Start path and refuses disconnected historical rows', async () => {
    const fresh = await session(null, 'STOP');
    const historical = await session(null, 'STOP');
    const sessions = ds.getRepository(Session);
    await sessions.update(fresh, { status: 'created', everStarted: false });
    await sessions.update(historical, { status: 'disconnected' });
    const resolver = new ProxyResolverService(ds, registry, context as unknown as ProxyAllocationContextService);
    await expect(resolver.prepareUserStart(historical, 'owner')).rejects.toThrow('PROXY_ROUTE_ATTEMPT_RETIRED');
    await sessions.update(historical, { everStarted: true });
    await expect(resolver.prepareUserStart(historical, 'owner')).rejects.toThrow('PROXY_ROUTE_ATTEMPT_RETIRED');
    await resolver.prepareUserStart(fresh, 'owner');
    expect(await resolver.resolve(fresh)).toMatchObject({ source: 'direct', lifecycleIntent: 'RUN', lifecycleGeneration: 1 });
  });

  it('assigns an untested proxy offline to stopped/failed legacy sessions under PROXY_ALLOW_UNVERIFIED_LOCAL', async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      PROXY_REGISTRY_ENABLED: 'true',
      PROXY_OFFLINE_ASSIGNMENT_ENABLED: 'true',
      PROXY_RUNTIME_ATTEMPTS_ENABLED: 'true',
      PROXY_ALLOW_UNVERIFIED_LOCAL: 'true',
      NODE_URL: '',
      BROWSER_PACKAGE_CLUSTER_MODE: 'false',
    });
    try {
      const target = await proxy(3);
      await ds.getRepository(Proxy).update(target, { lastTestStatus: null, lastTestAt: null });
      const failed = await session(null, 'RUN');
      const legacyNull = await session(null, 'STOP');
      await ds.getRepository(Session).update(failed, { status: 'failed', everStarted: true, nodeId: null, claimedAt: null, leaseExpiresAt: null });
      await ds.getRepository(Session).update(legacyNull, { status: 'disconnected', everStarted: null, nodeId: null, claimedAt: null, leaseExpiresAt: null });
      const res = await service.assign({ ...command(target, [failed, legacyNull]), offline: true });
      expect(res.response.status).toBe('COMPLETED');
      expect((await ds.getRepository(Session).findOneByOrFail({ id: failed })).assignedProxyId).toBe(target);
      expect((await ds.getRepository(Session).findOneByOrFail({ id: legacyNull })).assignedProxyId).toBe(target);
      context.capture.mockReturnValue({ runtime: { runtimeKind: null, retirementKind: 'baileys' }, support: () => 'unsupported' });
      const another = await session(null, 'STOP');
      await ds.getRepository(Session).update(another, { status: 'created', everStarted: false, nodeId: null, claimedAt: null, leaseExpiresAt: null });
      await expect(service.assign({ ...command(target, [another]), offline: true }))
        .rejects.toMatchObject({ response: { code: 'PROXY_ROUTING_UNSUPPORTED' } });
    } finally {
      env.restore();
    }
  });
});
