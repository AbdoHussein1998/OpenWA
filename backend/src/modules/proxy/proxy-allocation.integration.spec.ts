import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { Proxy } from './entities/proxy.entity';
import { ProxySecretService } from './proxy-secret.service';
import { ProxyRegistryService } from './proxy-registry.service';
import { ProxyDeploymentService } from './proxy-deployment.service';
import { ProxyAssignmentService, assertCentralizedCreateInput } from './proxy-assignment.service';
import { ProxyAllocationContextService, type ProxyAllocationContext } from './proxy-allocation-context.service';
import { AddManagedProxyFoundation1789614000000 } from '../../database/migrations/1789614000000-AddManagedProxyFoundation';
import { withProxyMutationTransaction } from './proxy-allocation-lock';

// Use the real migration, real TypeORM repositories and transaction helper. The context is
// a fixture, not evidence of actual browser/Baileys egress. Run with DATABASE_TYPE=better-sqlite3
// (or the project's SQLite default), never against a production database.
describe('creation-only allocation / migrated SQLite', () => {
  let ds: DataSource;
  let registry: ProxyRegistryService;
  let deployment: ProxyDeploymentService;
  let allocator: ProxyAssignmentService;
  let contexts: jest.Mocked<Pick<ProxyAllocationContextService, 'reserve' | 'capture' | 'assertCurrent'>>;
  let support: ProxyAllocationContext['support'];
  let release: jest.Mock;
  const config = { PROXY_SECRET_ACTIVE_KEY_ID: 'fixture', PROXY_SECRET_KEYS_JSON: JSON.stringify({ fixture: Buffer.alloc(32, 7).toString('base64') }) };
  const body = { name: 'fixture', scheme: 'http' as const, host: 'proxy.example', port: 8080, authMethod: 'none' as const };
  beforeEach(async () => {
    ds = await new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [Proxy, Session], synchronize: false }).initialize();
    await ds.query(`CREATE TABLE sessions (
      id varchar PRIMARY KEY NOT NULL, name varchar(100) UNIQUE NOT NULL,
      "ownerTeamLeaderId" varchar(36), status varchar(50) NOT NULL DEFAULT 'created',
      phone varchar(20), "targetPhone" varchar(20), "pushName" varchar(100), config text NOT NULL DEFAULT '{}',
      "proxyUrl" varchar(255), "proxyType" varchar(10), "connectedAt" text, "lastActiveAt" text,
      "nodeId" varchar(190), "claimedAt" text, "nodeUrl" varchar(2048), "leaseExpiresAt" text,
      "createdAt" datetime NOT NULL DEFAULT (datetime('now')), "updatedAt" datetime NOT NULL DEFAULT (datetime('now'))
    )`);
    await ds.transaction(manager => new AddManagedProxyFoundation1789614000000().up(manager.queryRunner!));
    registry = new ProxyRegistryService(ds, new ProxySecretService(new ConfigService(config)));
    deployment = new ProxyDeploymentService(ds, registry);
    release = jest.fn(); support = () => 'verified';
    const runtime: ProxyAllocationContext['runtime'] = { engine: 'baileys', instance: undefined, runtimeKind: null,
      retirementKind: 'baileys', key: 'fixture' } as unknown as ProxyAllocationContext['runtime'];
    contexts = { reserve: jest.fn(() => release), capture: jest.fn(() => ({ runtime, support: (network: Parameters<ProxyAllocationContext['support']>[0]) => support(network) })), assertCurrent: jest.fn() };
    allocator = new ProxyAssignmentService(ds, registry, contexts as unknown as ProxyAllocationContextService);
  });
  afterEach(async () => { if (ds?.isInitialized) await ds.destroy(); });
  const row = (name = randomUUID()) => ds.getRepository(Session).create({ name, status: SessionStatus.CREATED, proxyUrl: null, proxyType: null, config: {}, ownerTeamLeaderId: 'fixture-owner' });
  async function proxy(capacity: number, overrides: Partial<typeof body> = {}) {
    const saved = await registry.create({ ...body, ...overrides }); await ds.getRepository(Proxy).update(saved.id,{lastTestStatus:'SUCCEEDED',lastTestAt:new Date()}); await deployment.deploy(saved.id, { capacity }); return saved.id;
  }
  it('uses the committed row as reservation: 20 creations against capacity 3', async () => {
    const id = await proxy(3);
    const results = await Promise.all(Array.from({ length: 20 }, () => allocator.createNewSession(row())));
    expect(results.filter(s => s.assignedProxyId === id)).toHaveLength(3);
    expect(results.filter(s => s.assignedProxyId === null)).toHaveLength(17);
    expect(await registry.count(ds.manager, id)).toBe(3);
    for (const s of results) expect(s).toMatchObject({ ownerTeamLeaderId: 'fixture-owner', status: 'created', proxyUrl: null, proxyType: null, lifecycleIntent: 'UNSPECIFIED', everStarted: false, proxyConfigVersion: s.assignedProxyId ? 1 : 0 });
    expect(release).toHaveBeenCalledTimes(20);
  });
  it('does not retroactively allocate a direct session', async () => {
    const direct = await allocator.createNewSession(row());
    const id = await proxy(1); const managed = await allocator.createNewSession(row());
    expect(managed.assignedProxyId).toBe(id);
    expect(await ds.getRepository(Session).findOneByOrFail({ id: direct.id })).toMatchObject({ assignedProxyId: null, proxyConfigVersion: 0 });
  });
  it('preserves normalized allocation, stopped slots, and deterministic ties', async () => {
    const a = await proxy(2); const b = await proxy(4);
    // Stable equal deployment time; a is selected first by its earlier deployment time.
    await ds.getRepository(Proxy).update(a, { deployedAt: new Date(0) });
    await ds.getRepository(Proxy).update(b, { deployedAt: new Date(1000) });
    const result: (string | null)[] = [];
    for (let i = 0; i < 7; i++) {
      const saved = await allocator.createNewSession(row()); result.push(saved.assignedProxyId);
      await ds.getRepository(Session).update(saved.id, { status: SessionStatus.DISCONNECTED });
    }
    expect(result).toEqual([a, b, b, a, b, b, null]);
  });
  it('does not fall back to direct on an expired proxy test', async () => {
    const id = await proxy(2);
    await ds.getRepository(Proxy).update(id,{lastTestAt:new Date(1)});
    await expect(allocator.createNewSession(row())).rejects.toMatchObject({response:{code:'PROXY_ELIGIBILITY_UNCERTAIN'}});
  });

  it('fails closed for unknown support and permits direct only for verified unsupported', async () => {
    await proxy(2); support = () => 'unknown';
    await expect(allocator.createNewSession(row())).rejects.toMatchObject({ response: { code: 'PROXY_ELIGIBILITY_UNCERTAIN' } });
    expect(await ds.getRepository(Session).count()).toBe(0);
    support = () => 'unsupported';
    expect((await allocator.createNewSession(row())).assignedProxyId).toBeNull();
  });
  it('rolls back on provider change after insert and on duplicate name', async () => {
    const id = await proxy(2);
    contexts.assertCurrent.mockImplementationOnce(() => { throw new Error('stale selection'); });
    await expect(allocator.createNewSession(row())).rejects.toThrow('stale selection');
    expect(await ds.getRepository(Session).count()).toBe(0);
    const results = await Promise.allSettled([allocator.createNewSession(row('duplicate')), allocator.createNewSession(row('duplicate'))]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(await registry.count(ds.manager, id)).toBe(1);
  });
  it('rejects an unresolved secret rather than allocating direct', async () => {
    const id = await proxy(2); await ds.getRepository(Proxy).update(id, { secretRequired: true });
    await expect(allocator.createNewSession(row())).rejects.toMatchObject({ response: { code: 'PROXY_ALLOCATION_UNAVAILABLE' } });
    expect(await ds.getRepository(Session).count()).toBe(0);
  });
  it('observes serialized capacity reduction before allocating', async () => {
    const id = await proxy(2); await allocator.createNewSession(row());
    const [shrink, next] = await Promise.all([deployment.setCapacity(id, { capacity: 1 }), allocator.createNewSession(row())]);
    expect(shrink.response.freeCount).toBe(0); expect(next.assignedProxyId).toBeNull();
  });
  it('requires the allocation lock and rejects client route overrides', async () => {
    await expect(allocator.allocateForNewSession(ds.manager, contexts.capture())).rejects.toMatchObject({ response: { code: 'PROXY_ALLOCATION_UNAVAILABLE' } });
    expect(() => assertCentralizedCreateInput({ proxyUrl: null })).toThrow();
    expect(() => assertCentralizedCreateInput({ proxyType: 'http' })).toThrow();
    expect(() => assertCentralizedCreateInput({})).not.toThrow();
    expect(await withProxyMutationTransaction(ds, manager => allocator.allocateForNewSession(manager, contexts.capture()))).toBeNull();
  });
});
