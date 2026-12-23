import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { AddManagedProxyFoundation1789614000000 } from '../../database/migrations/1789614000000-AddManagedProxyFoundation';
import { BrowserSwitchGate } from '../../engine/browser/browser-switch-gate';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { Proxy } from './entities/proxy.entity';
import { ProxyOperation } from './entities/proxy-operation.entity';
import { ProxyReconfigurationJob } from './entities/proxy-reconfiguration-job.entity';
import { ProxyAllocationContextService } from './proxy-allocation-context.service';
import { ProxyDeploymentService } from './proxy-deployment.service';
import { ProxyJobStoreService } from './proxy-job-store.service';
import { ProxyOperationService } from './proxy-operation.service';
import { ProxyReconfigurationService } from './proxy-reconfiguration.service';
import { ProxyReconcilerService } from './proxy-reconciler.service';
import { ProxyRegistryService } from './proxy-registry.service';
import { ProxyResolverService } from './proxy-resolver.service';
import { ProxySecretService } from './proxy-secret.service';

describe('safe proxy deletion on migrated SQLite', () => {
  let source: DataSource;
  let registry: ProxyRegistryService;
  let deployment: ProxyDeploymentService;
  let reconfiguration: ProxyReconfigurationService;
  let jobs: ProxyJobStoreService;
  let operations: ProxyOperationService;
  let resolver: ProxyResolverService;
  let gate: BrowserSwitchGate;

  beforeEach(async () => {
    source = await new DataSource({
      type: 'better-sqlite3', database: ':memory:',
      entities: [Session, Proxy, ProxyOperation, ProxyReconfigurationJob], synchronize: false,
    }).initialize();
    await source.query(`CREATE TABLE sessions (id varchar PRIMARY KEY NOT NULL, name text UNIQUE NOT NULL,
      "ownerTeamLeaderId" varchar, status text NOT NULL DEFAULT 'created', phone text, "targetPhone" text,
      "pushName" text, config text DEFAULT '{}', "proxyUrl" text, "proxyType" text, "connectedAt" text,
      "lastActiveAt" text, "nodeId" text, "claimedAt" text, "nodeUrl" text, "leaseExpiresAt" text,
      "createdAt" datetime NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" datetime NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    await source.transaction(manager => new AddManagedProxyFoundation1789614000000().up(manager.queryRunner!));
    const config = new ConfigService();
    gate = new BrowserSwitchGate();
    // Deletion does not use compatibility evidence to remove a route.
    const context = {
      reserve: () => gate.reserveProxyAllocation(),
      capture: () => ({ support: () => 'verified' }),
      assertCurrent: () => undefined,
    } as unknown as ProxyAllocationContextService;
    registry = new ProxyRegistryService(source,new ProxySecretService(config));
    deployment = new ProxyDeploymentService(source,registry);
    reconfiguration = new ProxyReconfigurationService(source,registry,context);
    jobs = new ProxyJobStoreService(source);
    operations = new ProxyOperationService(source);
    resolver = new ProxyResolverService(source,registry,context);
  });

  afterEach(async () => { await source.destroy(); });

  async function proxy(deployed = true): Promise<string> {
    const record = await registry.create({name:'fixture',scheme:'http',host:'proxy.example',port:8080,authMethod:'none'});
    if (deployed) {
      await source.getRepository(Proxy).update(record.id,{lastTestStatus:'SUCCEEDED',lastTestAt:new Date()});
      await deployment.deploy(record.id,{capacity:20});
    }
    return record.id;
  }

  async function session(assignedProxyId: string | null, overrides: Partial<Session> = {}): Promise<string> {
    const id = randomUUID();
    await source.getRepository(Session).insert({
      id, name:id, assignedProxyId, proxyConfigVersion:assignedProxyId ? 1 : 0, lifecycleGeneration:3,
      status:SessionStatus.CREATED, ownerTeamLeaderId:'tenant', phone:'123', config:{webhookUrl:'https://fixture.invalid'},
      everStarted:false, ...overrides,
    });
    return id;
  }

  function boundJobs(operationId: string) {
    return source.getRepository(ProxyReconfigurationJob).findBy({operationId});
  }

  const owner = { nodeId:'owner', claimedAt:new Date(), leaseExpiresAt:new Date(Date.now() + 120_000) };

  it('snapshots only assigned rows, persists STOP across runtime states, and fences reconnect', async () => {
    const target = await proxy();
    const other = await proxy();
    const stopped = await session(target,{status:SessionStatus.DISCONNECTED,everStarted:null});
    const running = await session(target,{status:SessionStatus.READY,lifecycleIntent:'RUN',everStarted:true,...owner});
    const starting = await session(target,{status:SessionStatus.INITIALIZING,lifecycleIntent:'RUN',everStarted:true,...owner});
    const reconnecting = await session(target,{status:SessionStatus.DISCONNECTED,lifecycleIntent:'RUN',everStarted:true,
      ...owner,nodeId:'remote'});
    const unaffected = await session(other,{status:SessionStatus.READY,lifecycleIntent:'RUN',everStarted:true,...owner});
    const direct = await session(null);
    await source.getRepository(Session).update(running,{
      proxyUrl:'http://fixture.invalid:8080',proxyType:'http',legacyProxySecretRequired:true,
    });
    const expected = [stopped,running,starting,reconnecting];
    const result = await reconfiguration.deleteProxy(target,'admin');
    expect(result).toMatchObject({replayed:false,response:{status:'ACCEPTED',affectedCount:4}});
    expect(await source.getRepository(Proxy).findOneByOrFail({id:target})).toMatchObject({status:'DELETING'});
    for (const id of expected) {
      expect(await source.getRepository(Session).findOneByOrFail({id})).toMatchObject({
        id, assignedProxyId:null, proxyUrl:null, proxyType:null, legacyProxySecretRequired:false,
        proxyConfigVersion:2,lifecycleGeneration:4,lifecycleIntent:'STOP',phone:'123',ownerTeamLeaderId:'tenant',
        config:{webhookUrl:'https://fixture.invalid'},
      });
      await expect(resolver.resolve(id)).rejects.toMatchObject({response:{code:'PROXY_STOP_INTENT'}});
    }
    expect(await source.getRepository(Session).findOneByOrFail({id:running})).toMatchObject({status:'ready',nodeId:'owner'});
    expect(await source.getRepository(Session).findOneByOrFail({id:starting})).toMatchObject({status:'initializing'});
    expect(await source.getRepository(Session).findOneByOrFail({id:unaffected})).toMatchObject({
      assignedProxyId:other,proxyConfigVersion:1,lifecycleGeneration:3,status:'ready',lifecycleIntent:'RUN',
    });
    expect(await source.getRepository(Session).findOneByOrFail({id:direct})).toMatchObject({
      assignedProxyId:null,proxyConfigVersion:0,lifecycleGeneration:3,lifecycleIntent:'UNSPECIFIED',
    });
    const records = await boundJobs(result.response.id);
    expect(records.map(job => job.sessionId).sort()).toEqual(expected.sort());
    expect(records.every(job => job.action === 'STOP_ONLY' && job.retirementRequired && !job.retirementVerifiedAt)).toBe(true);
    const remoteJob = records.find(job => job.sessionId === reconnecting)!;
    expect(remoteJob.retirementOwnerId).toBe('remote');
    expect(await jobs.claim(remoteJob.id,'owner')).toBeNull();
    expect(await jobs.completeNeverStartedStop(records.find(job => job.sessionId === stopped)!.id)).toBeNull();
    await expect(deployment.setCapacity(target,{capacity:30})).rejects.toMatchObject({response:{code:'PROXY_DELETING'}});
  });

  it('replays concurrent requests, resumes from persisted jobs, and removes only after final proof', async () => {
    const target = await proxy();
    const spare = await proxy();
    const fresh = await session(target);
    const live = await session(target,{status:SessionStatus.READY,everStarted:true,lifecycleIntent:'RUN',...owner});
    const [accepted,replay] = await Promise.all([
      reconfiguration.deleteProxy(target,'admin-one'),
      reconfiguration.deleteProxy(target.toUpperCase(),'admin-two'),
    ]);
    expect(replay).toMatchObject({replayed:true,response:{id:accepted.response.id}});
    const resumed = new ProxyJobStoreService(source);
    const records = await boundJobs(accepted.response.id);
    const freshJob = records.find(job => job.sessionId === fresh)!;
    expect(await resumed.completeNeverStartedStop(freshJob.id)).toEqual({completedOperation:undefined});
    expect(await operations.get(accepted.response.id)).toMatchObject({status:'PROCESSING',succeededCount:1,pendingCount:1});
    expect(await source.getRepository(Proxy).findOneByOrFail({id:target})).toMatchObject({status:'DELETING'});
    await expect(reconfiguration.assign({actorId:'admin',scope:'single',proxyId:spare,sessionIds:[fresh]}))
      .rejects.toMatchObject({response:{code:'LIFECYCLE_BUSY'}});
    await source.getRepository(Session).update(fresh,owner);
    await expect(resolver.prepareUserStart(fresh,'owner')).rejects.toThrow('PROXY_ROUTE_ATTEMPT_RETIRED');

    const job = records.find(record => record.sessionId === live)!;
    const lease = (await resumed.claim(job.id,'owner'))!;
    const attempt = `baileys:${randomUUID()}`;
    await resumed.bindLiveStop(lease,live,attempt);
    await resumed.completeLiveStop(lease,live,attempt);
    expect(await source.getRepository(Proxy).findOneBy({id:target})).toBeNull();
    expect(await operations.get(accepted.response.id)).toMatchObject({status:'COMPLETED',succeededCount:2});
    expect(await boundJobs(accepted.response.id)).toHaveLength(2);
    expect(await reconfiguration.deleteProxy(target,'admin-two')).toMatchObject({
      replayed:true,response:{id:accepted.response.id,status:'COMPLETED'},
    });
    expect(await source.getRepository(Session).findOneByOrFail({id:live})).toMatchObject({
      phone:'123',status:'disconnected',lifecycleIntent:'STOP',assignedProxyId:null,
    });
    await expect(resolver.resolve(live)).rejects.toMatchObject({response:{code:'PROXY_STOP_INTENT'}});
    await resolver.prepareUserStart(live,'owner');
    expect(await resolver.resolve(live)).toMatchObject({source:'direct',proxyId:null,lifecycleIntent:'RUN'});
    expect(await registry.count(source.manager,spare)).toBe(0);
  });

  it('retains a failed job, tombstone, and STOP after the retry ceiling', async () => {
    const target = await proxy();
    const id = await session(target,{status:SessionStatus.READY,everStarted:true,...owner});
    const result = await reconfiguration.deleteProxy(target,'admin');
    const [job] = await boundJobs(result.response.id);
    const attempt = `chromium-direct:${randomUUID()}`;
    for (let retry = 0; retry < 5; retry++) {
      const lease = (await jobs.claim(job.id,'owner'))!;
      await jobs.bindLiveStop(lease,id,attempt);
      await jobs.retry(lease,'RETIREMENT_UNVERIFIED');
      await source.getRepository(ProxyReconfigurationJob).update(job.id,{nextAttemptAt:null});
    }
    expect(await operations.get(result.response.id)).toMatchObject({
      status:'FAILED',lastErrorCode:'RETIREMENT_UNVERIFIED',sessions:[{sessionId:id,retirementPending:true}],
    });
    expect(await source.getRepository(Proxy).findOneByOrFail({id:target})).toMatchObject({status:'DELETING'});
    expect(await source.getRepository(Session).findOneByOrFail({id})).toMatchObject({
      status:'ready',lifecycleIntent:'STOP',phone:'123',assignedProxyId:null,
    });
    await expect(resolver.prepareUserStart(id,'owner')).rejects.toThrow('PROXY_ROUTE_ATTEMPT_RETIRED');
  });

  it('retains the tombstone and rolls back completion while a foreign-key reference remains', async () => {
    const target = await proxy();
    const first = await session(target);
    const unexpected = await session(null);
    const result = await reconfiguration.deleteProxy(target,'admin');
    const [job] = await boundJobs(result.response.id);
    await source.getRepository(Session).update(unexpected,{assignedProxyId:target});
    await expect(jobs.completeNeverStartedStop(job.id)).rejects.toMatchObject({response:{code:'LIFECYCLE_BUSY'}});
    expect(await source.getRepository(ProxyReconfigurationJob).findOneByOrFail({id:job.id})).toMatchObject({
      status:'PENDING',retirementVerifiedAt:null,sessionId:first,
    });
    expect(await source.getRepository(Proxy).findOneByOrFail({id:target})).toMatchObject({status:'DELETING'});
    await source.getRepository(Session).update(unexpected,{assignedProxyId:null});
    await jobs.completeNeverStartedStop(job.id);
    expect(await source.getRepository(Proxy).findOneBy({id:target})).toBeNull();
  });

  it('rolls back the tombstone, operation, and affected rows when a generation cannot advance', async () => {
    const target = await proxy();
    const ids = [await session(target),await session(target)].sort();
    await source.getRepository(Session).update(ids[1],{lifecycleGeneration:2147483647});
    await expect(reconfiguration.deleteProxy(target,'admin')).rejects.toMatchObject({response:{code:'PROXY_GENERATION_INVALID'}});
    expect(await source.getRepository(Session).findOneByOrFail({id:ids[0]})).toMatchObject({
      assignedProxyId:target,lifecycleGeneration:3,proxyConfigVersion:1,
    });
    expect(await source.getRepository(Proxy).findOneByOrFail({id:target})).toMatchObject({status:'DEPLOYED'});
    expect(await source.getRepository(ProxyOperation).count()).toBe(0);
    expect(await source.getRepository(ProxyReconfigurationJob).count()).toBe(0);
  });

  it('blocks unused cleanup while a related retirement remains unresolved', async () => {
    const id = await proxy();
    const operationId = randomUUID();
    await source.getRepository(ProxyOperation).insert({id:operationId,proxyId:id,type:'PROXY_UPDATE',actorId:'admin',
      endpointScope:'fixture',affectedCount:1,status:'FAILED'});
    await source.getRepository(ProxyReconfigurationJob).insert({id:randomUUID(),operationId,sessionId:randomUUID(),
      reason:'PROXY_UPDATE',action:'RESTART_IF_RUNNING',status:'FAILED',attempts:5,desiredLifecycleGeneration:1,
      desiredProxyConfigVersion:1,retirementRequired:true});
    await expect(reconfiguration.deleteProxy(id,'admin')).rejects.toMatchObject({response:{code:'LIFECYCLE_BUSY'}});
    expect(await registry.load(source.manager,id)).toMatchObject({status:'DEPLOYED'});
  });

  it('finalizes a zero-session deletion atomically and rejects maintenance conflicts', async () => {
    const target = await proxy(false);
    const release = gate.reserveMaintenance();
    try {
      await expect(reconfiguration.deleteProxy(target,'admin')).rejects.toMatchObject({response:{code:'LIFECYCLE_BUSY'}});
    } finally { release(); }
    expect(await source.getRepository(Proxy).findOneByOrFail({id:target})).toMatchObject({status:'SAVED'});
    const result = await reconfiguration.deleteProxy(target,'admin');
    expect(result).toMatchObject({replayed:false,response:{status:'COMPLETED',affectedCount:0}});
    expect(await source.getRepository(Proxy).findOneBy({id:target})).toBeNull();
    expect(await operations.get(result.response.id)).toMatchObject({status:'COMPLETED',sessions:[]});
    expect(await reconfiguration.deleteProxy(target,'admin')).toMatchObject({replayed:true,response:{id:result.response.id}});
    await expect(reconfiguration.deleteProxy(randomUUID(),'admin')).rejects.toMatchObject({response:{code:'PROXY_NOT_FOUND'}});
  });

  it('rolls back deletion when a competing assignment already has a pending job', async () => {
    const target = await proxy();
    const id = await session(null);
    const assignment = await reconfiguration.assign({actorId:'admin',scope:'single',proxyId:target,sessionIds:[id]});
    await expect(reconfiguration.deleteProxy(target,'admin')).rejects.toMatchObject({response:{code:'LIFECYCLE_BUSY'}});
    expect(await source.getRepository(Proxy).findOneByOrFail({id:target})).toMatchObject({status:'DEPLOYED'});
    expect(await source.getRepository(ProxyOperation).countBy({type:'PROXY_DELETE'})).toBe(0);
    expect((await boundJobs(assignment.response.id))[0]).toMatchObject({status:'PENDING',action:'KEEP_STOPPED'});
  });

  it('finalizes from the worker and audits once after commit', async () => {
    const target = await proxy();
    const first = await session(target);
    const second = await session(target);
    const result = await reconfiguration.deleteProxy(target,'admin');
    const record = jest.fn(async () => {
      expect(await source.getRepository(Proxy).findOneBy({id:target})).toBeNull();
    });
    const worker = new ProxyReconcilerService(jobs,{reserve:() => gate.reserveProxyAllocation()} as never,
      {hasLocalProxyRuntime:() => false,isProxyLifecycleBusy:()=>false,canReconcileIdleStop:()=>true,discardVerifiedProxyStopHandle:async()=>undefined,publishCommittedProxyStop:async()=>undefined} as never,{nodeId:'owner',owns:() => false} as never,{record} as never);
    await worker.tick();
    await worker.tick();
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith('completed',undefined,{
      operationId:result.response.id,proxyId:target,sessionId:undefined,
    });
    expect(await operations.get(result.response.id)).toMatchObject({
      status:'COMPLETED',sessions:[first,second].sort().map(sessionId => ({
        sessionId,status:'SUCCEEDED',lastErrorCode:null,retirementPending:false,
      })),
    });
  });
});
