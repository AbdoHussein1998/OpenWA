import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { Proxy } from './entities/proxy.entity';
import { Session } from '../session/entities/session.entity';
import { ProxyDeploymentService } from './proxy-deployment.service';
import { ProxyRegistryService } from './proxy-registry.service';
import { ProxySecretService } from './proxy-secret.service';
import { AddManagedProxyFoundation1789614000000 } from '../../database/migrations/1789614000000-AddManagedProxyFoundation';
import { withProxyMutationTransaction } from './proxy-allocation-lock';

describe('proxy deployment / migrated SQLite', () => {
  let ds: DataSource;
  let registry: ProxyRegistryService;
  let deployment: ProxyDeploymentService;
  const body = { name: 'fixture', scheme: 'http' as const, host: 'proxy.example', port: 8080, authMethod: 'none' as const };
  beforeEach(async () => {
    ds = await new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [Proxy, Session], synchronize: false }).initialize();
    await ds.query('CREATE TABLE sessions (id varchar PRIMARY KEY NOT NULL, name text UNIQUE NOT NULL, "proxyUrl" text, "proxyType" text, status text NOT NULL)');
    await ds.transaction(manager => new AddManagedProxyFoundation1789614000000().up(manager.queryRunner!));
    const secrets = new ProxySecretService(new ConfigService({ PROXY_SECRET_ACTIVE_KEY_ID: 'fixture', PROXY_SECRET_KEYS_JSON: JSON.stringify({ fixture: Buffer.alloc(32, 7).toString('base64') }) }));
    registry = new ProxyRegistryService(ds, secrets);
    deployment = new ProxyDeploymentService(ds, registry);
  });
  afterEach(async () => { jest.restoreAllMocks(); if (ds?.isInitialized) await ds.destroy(); });
  async function addSession(status: string, proxyId: string | null = null) {
    const id = randomUUID();
    await ds.query('INSERT INTO sessions (id,name,status,"assignedProxyId","proxyConfigVersion","lifecycleGeneration") VALUES (?,?,?,?,?,?)', [id,id,status,proxyId,2,3]);
    return id;
  }
  async function sessions() { return ds.query('SELECT * FROM sessions ORDER BY id'); }
  async function assertNoJobs() {
    expect(await ds.query('SELECT * FROM proxy_operations')).toEqual([]);
    expect(await ds.query('SELECT * FROM proxy_reconfiguration_jobs')).toEqual([]);
  }

  it('deploys without touching existing session rows, versions, operations or jobs', async () => {
    const dto = await registry.create(body);
    await ds.getRepository(Proxy).update(dto.id,{lastTestStatus:'SUCCEEDED',lastTestAt:new Date()});
    await addSession('ready'); await addSession('disconnected'); await addSession('created');
    const before = await sessions();
    expect(await deployment.deploy(dto.id, { capacity: 3 })).toMatchObject({ changed: true, response: { status: 'DEPLOYED', capacity: 3, assignedCount: 0, freeCount: 3, affectedCount: 0 } });
    expect(await sessions()).toEqual(before); await assertNoJobs();
    const deployed = await registry.load(ds.manager, dto.id);
    expect(deployed.deployedAt).toBeInstanceOf(Date);
    expect(deployed.configRevision).toBe(0);
    expect(await deployment.deploy(dto.id, { capacity: 3, existingSessionIds: [] })).toMatchObject({ changed: false });
    expect(await registry.load(ds.manager, dto.id)).toEqual(deployed);
  });
  it('counts all bound statuses and rejects an undersized capacity atomically', async () => {
    const dto = await registry.create(body);
    await ds.getRepository(Proxy).update(dto.id,{lastTestStatus:'SUCCEEDED',lastTestAt:new Date()});
    await deployment.deploy(dto.id, { capacity: 5 });
    for (const status of ['ready','created','disconnected','failed','initializing']) await addSession(status, dto.id);
    await addSession('ready');
    const before = await sessions(); const proxyBefore = await registry.load(ds.manager,dto.id);
    await expect(deployment.setCapacity(dto.id, { capacity: 4 })).rejects.toMatchObject({ response: { code: 'CAPACITY_BELOW_ASSIGNED' } });
    expect(await registry.load(ds.manager,dto.id)).toEqual(proxyBefore);
    expect(await deployment.setCapacity(dto.id, { capacity: 6 })).toMatchObject({ changed: true, response: { assignedCount: 5, freeCount: 1, capacity: 6 } });
    expect(await deployment.setCapacity(dto.id, { capacity: 5 })).toMatchObject({ changed: true, response: { assignedCount: 5, freeCount: 0 } });
    expect(await deployment.setCapacity(dto.id, { capacity: 5 })).toMatchObject({ changed: false });
    expect(await registry.load(ds.manager,dto.id)).toMatchObject({ deployedAt: proxyBefore.deployedAt, configRevision: proxyBefore.configRevision });
    expect(await sessions()).toEqual(before); await assertNoJobs();
  });
  it('rejects explicit selection or start without partial deployment', async () => {
    const dto = await registry.create(body);
    await ds.getRepository(Proxy).update(dto.id,{lastTestStatus:'SUCCEEDED',lastTestAt:new Date()}); const id = await addSession('ready'); const before = await sessions();
    await expect(deployment.deploy(dto.id, { capacity: 3, existingSessionIds: [id] })).rejects.toMatchObject({ response: { code: 'RECONCILIATION_NOT_ENABLED' } });
    await expect(deployment.deploy(dto.id, { capacity: 3, startPolicy: 'start' })).rejects.toMatchObject({ response: { code: 'RECONCILIATION_NOT_ENABLED' } });
    expect(await registry.load(ds.manager,dto.id)).toMatchObject({ status:'SAVED', capacity:null });
    expect(await sessions()).toEqual(before); await assertNoJobs();
  });
  it('rejects invalid capacity, missing, SAVED and DELETING targets', async () => {
    const dto = await registry.create(body);
    await ds.getRepository(Proxy).update(dto.id,{lastTestStatus:'SUCCEEDED',lastTestAt:new Date()});
    for (const capacity of [0,-1,1.5,2147483648,NaN]) await expect(deployment.deploy(dto.id,{capacity})).rejects.toMatchObject({ response:{code:'PROXY_CAPACITY_INVALID'} });
    await expect(deployment.setCapacity(dto.id,{capacity:2})).rejects.toMatchObject({response:{code:'PROXY_NOT_DEPLOYED'}});
    await expect(deployment.deploy(randomUUID(),{capacity:2})).rejects.toMatchObject({response:{code:'PROXY_NOT_FOUND'}});
    await ds.getRepository(Proxy).update(dto.id,{status:'DELETING'});
    await expect(deployment.deploy(dto.id,{capacity:2})).rejects.toMatchObject({response:{code:'PROXY_DELETING'}});
    await expect(deployment.setCapacity(dto.id,{capacity:2})).rejects.toMatchObject({response:{code:'PROXY_DELETING'}});
  });
  it('allows deployment after a recent TCP connection without verifying the route',async()=>{
    const dto=await registry.create(body);
    for(const code of ['DNS','CONNECT','OFFLINE','CONNECT_TIMEOUT','PORT_BLOCKED','CONFIG','TIMEOUT','FAILED']){
      await ds.getRepository(Proxy).update(dto.id,{lastTestStatus:code,lastTestAt:new Date()});
      await expect(deployment.deploy(dto.id,{capacity:1})).rejects.toMatchObject({response:{code:'PROXY_TEST_REQUIRED'}});
    }
    await ds.getRepository(Proxy).update(dto.id,{lastTestStatus:'TUNNEL_TIMEOUT',lastTestAt:new Date()});
    expect((await registry.list())[0]).toMatchObject({connectionCurrent:true,testCurrent:false,engineEligibility:'unknown'});
    await expect(deployment.deploy(dto.id,{capacity:1})).resolves.toMatchObject({changed:true});
  });
  it('allows deploying an untested proxy only when PROXY_ALLOW_UNVERIFIED_LOCAL is enabled',async()=>{
    const dto=await registry.create(body);
    await expect(deployment.deploy(dto.id,{capacity:1})).rejects.toMatchObject({response:{code:'PROXY_TEST_REQUIRED'}});
    const env=jest.replaceProperty(process,'env',{
      ...process.env,
      PROXY_REGISTRY_ENABLED:'true',
      PROXY_OFFLINE_ASSIGNMENT_ENABLED:'true',
      PROXY_RUNTIME_ATTEMPTS_ENABLED:'true',
      PROXY_ALLOW_UNVERIFIED_LOCAL:'true',
      NODE_URL:'',
      BROWSER_PACKAGE_CLUSTER_MODE:'false',
    });
    try {
      await expect(deployment.deploy(dto.id,{capacity:1})).resolves.toMatchObject({changed:true});
    } finally { env.restore(); }
  });
  it('fails closed for unavailable credentials and requires a fresh connection', async () => {
    const dto = await registry.create({...body,authMethod:'username-password',username:'fixture',password:'fixture-secret'});
    await ds.getRepository(Proxy).update(dto.id,{secretRequired:true});
    await expect(deployment.deploy(dto.id,{capacity:2})).rejects.toMatchObject({response:{code:'PROXY_SECRET_UNAVAILABLE'}});
    await ds.getRepository(Proxy).update(dto.id,{secretRequired:false,lastTestStatus:'CONNECT'});
    await expect(deployment.deploy(dto.id,{capacity:2})).rejects.toMatchObject({response:{code:'PROXY_TEST_REQUIRED'}});
    for (const age of [86400001,-60000]) {
      await ds.getRepository(Proxy).update(dto.id,{lastTestStatus:'SUCCEEDED',lastTestAt:new Date(Date.now()-age)});
      await expect(deployment.deploy(dto.id,{capacity:2})).rejects.toMatchObject({response:{code:'PROXY_TEST_REQUIRED'}});
    }
    await ds.getRepository(Proxy).update(dto.id,{lastTestAt:new Date()});
    await deployment.deploy(dto.id,{capacity:2});
    await expect(deployment.deploy(dto.id,{capacity:3})).rejects.toMatchObject({response:{code:'PROXY_ALREADY_DEPLOYED'}});
  });
  it('serializes simultaneous duplicate deployments', async () => {
    const dto = await registry.create(body);
    await ds.getRepository(Proxy).update(dto.id,{lastTestStatus:'SUCCEEDED',lastTestAt:new Date()});
    const results = await Promise.all([deployment.deploy(dto.id,{capacity:2}),deployment.deploy(dto.id,{capacity:2})]);
    expect(results.filter(r => r.changed)).toHaveLength(1); await assertNoJobs();
  });
  it('sees committed assignment writes from a participating writer before shrinking', async () => {
    const dto = await registry.create(body);
    await ds.getRepository(Proxy).update(dto.id,{lastTestStatus:'SUCCEEDED',lastTestAt:new Date()}); await deployment.deploy(dto.id,{capacity:3});
    // A future allocator is represented by a transaction-scoped DB fixture, not production allocation code.
    await addSession('created',dto.id);
    const writer = withProxyMutationTransaction(ds,async manager => {
      const id = randomUUID();
      await manager.query('INSERT INTO sessions (id,name,status,"assignedProxyId") VALUES (?,?,?,?)',[id,id,'disconnected',dto.id]);
    });
    const shrink = deployment.setCapacity(dto.id,{capacity:1});
    await Promise.all([writer,expect(shrink).rejects.toMatchObject({response:{code:'CAPACITY_BELOW_ASSIGNED'}})]);
    expect(await registry.load(ds.manager,dto.id)).toMatchObject({capacity:3});
    expect(await registry.count(ds.manager,dto.id)).toBe(2);
  });
});
