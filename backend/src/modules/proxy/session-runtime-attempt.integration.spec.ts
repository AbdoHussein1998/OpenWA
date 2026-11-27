import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { AddManagedProxyFoundation1789614000000 } from '../../database/migrations/1789614000000-AddManagedProxyFoundation';
import { AddSessionRuntimeAttempts1789617600000 } from '../../database/migrations/1789617600000-AddSessionRuntimeAttempts';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { SessionOwnershipService } from '../session/session-ownership.service';
import { Proxy } from './entities/proxy.entity';
import { ProxyOperation } from './entities/proxy-operation.entity';
import { ProxyReconfigurationJob } from './entities/proxy-reconfiguration-job.entity';
import { SessionRuntimeAttempt } from './entities/session-runtime-attempt.entity';
import { ProxyAllocationContextService } from './proxy-allocation-context.service';
import { ProxyJobStoreService } from './proxy-job-store.service';
import { ProxyRegistryService } from './proxy-registry.service';
import { ProxyResolverService } from './proxy-resolver.service';
import { SessionRuntimeAttemptService, type RuntimeReservation } from './session-runtime-attempt.service';

// Fixture proof only: actual TypeORM and migrated SQLite, no browser/socket certification.
describe('durable session runtime attempts', () => {
  let ds: DataSource, ledger: SessionRuntimeAttemptService, resolver: ProxyResolverService;
  let ownership: SessionOwnershipService, oldFlag: string | undefined;
  beforeEach(async () => {
    oldFlag = process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED;
    process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED = 'true';
    ds = await new DataSource({type:'better-sqlite3', database:':memory:', synchronize:false,
      entities:[Session,Proxy,ProxyOperation,ProxyReconfigurationJob,SessionRuntimeAttempt]}).initialize();
    await ds.query(`CREATE TABLE sessions (id varchar PRIMARY KEY NOT NULL, name text UNIQUE NOT NULL,
      "ownerTeamLeaderId" varchar, status text NOT NULL DEFAULT 'created', phone text, "targetPhone" text,
      "pushName" text, config text DEFAULT '{}', "proxyUrl" text, "proxyType" text, "connectedAt" text,
      "lastActiveAt" text, "nodeId" text, "claimedAt" text, "nodeUrl" text, "leaseExpiresAt" text,
      "createdAt" datetime NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" datetime NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    await ds.transaction(manager => new AddManagedProxyFoundation1789614000000().up(manager.queryRunner!));
    await ds.transaction(manager => new AddSessionRuntimeAttempts1789617600000().up(manager.queryRunner!));
    ledger = new SessionRuntimeAttemptService(ds);
    ownership = new SessionOwnershipService(ds.getRepository(Session),new ConfigService({session:{nodeId:'fixture-owner'}}),ledger);
    const context = {capture: () => ({runtime:{engine:'baileys',key:'fixture',runtimeKind:null,retirementKind:'baileys'},support:()=> 'verified'}),
      assertCurrent:()=>undefined} as unknown as ProxyAllocationContextService;
    resolver = new ProxyResolverService(ds, {} as ProxyRegistryService, context, ledger);
  });
  afterEach(async () => {
    if (oldFlag === undefined) delete process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED;
    else process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED = oldFlag;
    if (ds?.isInitialized) await ds.destroy();
  });
  async function session(everStarted: boolean|null = false) {
    const id = randomUUID();
    await ds.getRepository(Session).insert({id,name:id,everStarted,phone:'123'});
    expect(await ownership.claim(id)).toBe(true);
    return id;
  }
  const admit = async (id: string) => (await resolver.admitRuntime(await resolver.resolve(id),ownership.nodeId,randomUUID())).reservation!;
  async function retire(attempt: RuntimeReservation) {
    // Simulate a trusted adapter that has actually closed its exact transport.
    const ref = `baileys:${attempt.id}`;
    await ledger.beginRetirement(attempt,ref);
    await ledger.finishRetirement(attempt,ref);
  }
  it('tracks repeated launches, persists STOP, and preserves lineage when enrollment is disabled', async () => {
    const id = await session();
    const first = await admit(id);
    await ledger.activate(first);
    expect(await ledger.requestStop(id,ownership.nodeId,true)).toBe(true);
    await expect(ledger.assertAdmitted(first)).rejects.toThrow();
    await retire(first);
    await ds.getRepository(Session).update(id,{status:SessionStatus.DISCONNECTED});
    await ownership.release(id);
    expect(await ownership.claim(id)).toBe(true);
    await resolver.prepareUserStart(id,ownership.nodeId);
    process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED = 'false';
    const second = await admit(id);
    expect(second.id).not.toBe(first.id);
    expect(await ds.getRepository(SessionRuntimeAttempt).countBy({sessionId:id})).toBe(2);
    expect(await ledger.hasRetiredLineage(ds.manager,id)).toBe(false);
    await retire(second);
    expect(await ledger.hasRetiredLineage(ds.manager,id)).toBe(true);
    expect(await ds.getRepository(Session).findOneByOrFail({id})).toMatchObject({phone:'123',everStarted:true,lifecycleIntent:'RUN'});
  });
  it('rejects a second reservation, ownership release and foreign incarnation even after lease expiry', async () => {
    const id = await session();
    const first = await admit(id);
    await expect(admit(id)).rejects.toThrow();
    await ownership.release(id);
    expect((await ds.getRepository(Session).findOneByOrFail({id})).nodeId).toBe(ownership.nodeId);
    await ds.getRepository(Session).update(id,{leaseExpiresAt:new Date(Date.now()-1000)});
    const other = new SessionRuntimeAttemptService(ds);
    const peer = new SessionOwnershipService(ds.getRepository(Session),new ConfigService({session:{nodeId:'peer'}}),other);
    expect(await peer.claim(id)).toBe(false);
    await expect(other.beginRetirement(first,`baileys:${first.id}`)).rejects.toThrow();
    expect(await ledger.hasOpen(ds.manager,id)).toBe(true);
  });
  async function deletionFixture(retired: boolean, failed = false, expired = true) {
    const id = await session();
    const attempt = await admit(id);
    await ledger.activate(attempt);
    await ledger.requestStop(id,ownership.nodeId,true);
    if (retired) await retire(attempt);
    const row = await ds.getRepository(Session).findOneByOrFail({id});
    const proxyId = randomUUID(), operationId = randomUUID(), jobId = randomUUID();
    await ds.getRepository(Proxy).insert({id:proxyId,name:'fixture',scheme:'http',host:'fixture.invalid',port:8080,status:'DELETING'});
    await ds.getRepository(ProxyOperation).insert({id:operationId,type:'PROXY_DELETE',proxyId,actorId:'admin',endpointScope:'fixture',affectedCount:1,status:failed?'FAILED':'PROCESSING'});
    await ds.getRepository(ProxyReconfigurationJob).insert({id:jobId,operationId,sessionId:id,reason:'PROXY_DELETE',action:'STOP_ONLY',
      status:failed?'FAILED':'PENDING',attempts:failed?5:0,desiredLifecycleGeneration:row.lifecycleGeneration,desiredProxyConfigVersion:row.proxyConfigVersion,
      retirementRequired:true,retirementOwnerId:ownership.nodeId,retirementAttemptId:`baileys:${attempt.id}`});
    if (expired) await ds.getRepository(Session).update(id,{leaseExpiresAt:new Date(Date.now()-1_000)});
    return {id,attempt,proxyId,operationId,jobId};
  }
  it('polls and replays committed retirement after an expired owner and worker claim', async () => {
    const f = await deletionFixture(true);
    await ds.getRepository(ProxyReconfigurationJob).update(f.jobId,{status:'RUNNING',leaseToken:randomUUID(),leaseOwner:ownership.nodeId,leaseUntil:new Date(Date.now()-1_000)});
    const jobs = new ProxyJobStoreService(ds,new SessionRuntimeAttemptService(ds));
    expect((await jobs.due('new-node')).map(j=>j.id)).toContain(f.jobId);
    expect(await jobs.recoverVerifiedStop(f.jobId)).toMatchObject({completedOperation:{operationId:f.operationId}});
    expect(await ds.getRepository(Session).findOneByOrFail({id:f.id})).toMatchObject({status:SessionStatus.DISCONNECTED,nodeId:null,lifecycleIntent:'STOP',phone:'123'});
    expect(await ds.getRepository(Proxy).findOneBy({id:f.proxyId})).toBeNull();
    expect(await jobs.recoverVerifiedStop(f.jobId)).toBeNull();
  });
  it('completes a locally owned idle tracked deletion without a new claim', async () => {
    const f = await deletionFixture(true,false,false);
    const jobs = new ProxyJobStoreService(ds,ledger);
    expect(await jobs.recoverVerifiedStop(f.jobId)).toBeNull();
    expect(await jobs.recoverVerifiedStop(f.jobId,ownership.nodeId)).toMatchObject({completedOperation:{operationId:f.operationId}});
    expect(await ds.getRepository(ProxyReconfigurationJob).findOneByOrFail({id:f.jobId})).toMatchObject({status:'SUCCEEDED',attempts:0});
    expect(await ds.getRepository(Session).findOneByOrFail({id:f.id})).toMatchObject({status:SessionStatus.DISCONNECTED,nodeId:ownership.nodeId,phone:'123'});
    expect(await ds.getRepository(Proxy).findOneBy({id:f.proxyId})).toBeNull();
  });
  it('replays committed local proof even at the total retry limit', async () => {
    const f = await deletionFixture(true,true,false);
    const jobs = new ProxyJobStoreService(ds,ledger);
    await ds.getRepository(ProxyReconfigurationJob).update(f.jobId,{attempts:8});
    expect(await jobs.requeueFailed(f.operationId,f.id,8,ownership.nodeId)).toBe(true);
    expect(await jobs.recoverVerifiedStop(f.jobId,ownership.nodeId)).toMatchObject({completedOperation:{operationId:f.operationId}});
    expect(await ds.getRepository(ProxyReconfigurationJob).findOneByOrFail({id:f.jobId})).toMatchObject({status:'SUCCEEDED',attempts:8});
  });
  it('does not poll or recover expired foreign owners with unresolved attempts', async () => {
    const f = await deletionFixture(false);
    const jobs = new ProxyJobStoreService(ds,new SessionRuntimeAttemptService(ds));
    expect((await jobs.due('new-node')).map(j=>j.id)).not.toContain(f.jobId);
    expect(await jobs.recoverVerifiedStop(f.jobId)).toBeNull();
    expect(await ds.getRepository(Proxy).findOneBy({id:f.proxyId})).toMatchObject({status:'DELETING'});
  });
  it('requeues failed verified STOP once and completes through normal recovery', async () => {
    const f = await deletionFixture(true,true);
    const jobs = new ProxyJobStoreService(ds,new SessionRuntimeAttemptService(ds));
    expect(await jobs.requeueFailed(f.operationId,f.id,5)).toBe(true);
    expect(await jobs.requeueFailed(f.operationId,f.id,5)).toBe(false);
    expect(await ds.getRepository(ProxyReconfigurationJob).findOneByOrFail({id:f.jobId})).toMatchObject({status:'PENDING',attempts:5,retirementVerifiedAt:null});
    expect(await jobs.recoverVerifiedStop(f.jobId)).toMatchObject({completedOperation:{operationId:f.operationId}});
  });
  it('rejects same-node different-incarnation claims and renewals after ownership changes', async () => {
    const f = await deletionFixture(false,false,false);
    const jobs = new ProxyJobStoreService(ds,ledger);
    const peer = new ProxyJobStoreService(ds,new SessionRuntimeAttemptService(ds));
    expect(await peer.claim(f.jobId,ownership.nodeId)).toBeNull();
    const lease = (await jobs.claim(f.jobId,ownership.nodeId))!;
    expect(lease).toBeTruthy();
    await jobs.renew(lease);
    await expect(peer.renew(lease)).rejects.toMatchObject({response:{code:'PROXY_JOB_LEASE_LOST'}});
    await ds.getRepository(Session).update(f.id,{claimedAt:new Date(Date.now()+10_000)});
    await expect(jobs.renew(lease)).rejects.toMatchObject({response:{code:'PROXY_JOB_LEASE_LOST'}});
  });

  it('does not infer historical lineage and refuses downgrade while history exists', async () => {
    const id = await session(null);
    const result = await resolver.admitRuntime(await resolver.resolve(id),ownership.nodeId,randomUUID());
    expect(result.reservation).toBeUndefined();
    expect(await ledger.hasRetiredLineage(ds.manager,id)).toBe(false);
    await admit(await session());
    await expect(ds.transaction(manager => new AddSessionRuntimeAttempts1789617600000().down(manager.queryRunner!))).rejects.toThrow('RUNTIME_ATTEMPT_HISTORY_PREVENTS_DOWNGRADE');
  });
});
