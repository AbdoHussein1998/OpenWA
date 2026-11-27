/* istanbul ignore file -- real PostgreSQL CI only. Uses a unique disposable schema. */
import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { AddManagedProxyFoundation1789614000000 } from '../1789614000000-AddManagedProxyFoundation';
import { withProxyMutationTransaction } from '../../../modules/proxy/proxy-allocation-lock';
import { Session } from '../../../modules/session/entities/session.entity';
import { Proxy } from '../../../modules/proxy/entities/proxy.entity';
import { ProxyOperation } from '../../../modules/proxy/entities/proxy-operation.entity';
import { ProxyReconfigurationJob } from '../../../modules/proxy/entities/proxy-reconfiguration-job.entity';
import { ProxyJobStoreService } from '../../../modules/proxy/proxy-job-store.service';
import { ProxyResolverService } from '../../../modules/proxy/proxy-resolver.service';
import { ProxyReconfigurationService } from '../../../modules/proxy/proxy-reconfiguration.service';
import { ProxyRegistryService } from '../../../modules/proxy/proxy-registry.service';
import { ProxySecretService } from '../../../modules/proxy/proxy-secret.service';
import type { ProxyAllocationContextService } from '../../../modules/proxy/proxy-allocation-context.service';
import { ConfigService } from '@nestjs/config';

(process.env.DATABASE_TYPE === 'postgres' ? describe : describe.skip)('managed proxy foundation / PostgreSQL', () => {
  it('upgrades legacy rows, enforces FK, serializes two connections and fences live STOP completion', async () => {
    const schema = `proxy_test_${randomUUID().replace(/-/g, '')}`;
    const connection = {
      type: 'postgres' as const,
      host: process.env.DATABASE_HOST || 'localhost',
      port: Number(process.env.DATABASE_PORT || 5432),
      username: process.env.DATABASE_USERNAME || 'al-hakim',
      password: process.env.DATABASE_PASSWORD || 'al-hakim',
      database: process.env.DATABASE_NAME || 'al-hakim',
      synchronize: false,
    };
    const admin = new DataSource(connection);
    const configured = { ...connection, schema, extra: { options: `-c search_path=${schema},public` },
      entities: [Session, Proxy, ProxyOperation, ProxyReconfigurationJob] };
    const a = new DataSource(configured);
    const b = new DataSource(configured);
    const migration = new AddManagedProxyFoundation1789614000000();
    try {
      await admin.initialize();
      await admin.query(`CREATE SCHEMA "${schema}"`);
      await a.initialize(); await b.initialize();
      await a.query(`CREATE TABLE sessions (id varchar PRIMARY KEY NOT NULL, name varchar NOT NULL,
        status varchar NOT NULL DEFAULT 'ready', phone varchar, "targetPhone" varchar, "pushName" varchar,
        config text DEFAULT '{}', "proxyUrl" varchar, "proxyType" varchar, "ownerTeamLeaderId" varchar,
        "connectedAt" timestamp, "lastActiveAt" timestamp, "nodeId" varchar, "claimedAt" timestamp,
        "leaseExpiresAt" timestamp, "nodeUrl" varchar, "createdAt" timestamp DEFAULT NOW(),
        "updatedAt" timestamp DEFAULT NOW())`);
      await a.query('INSERT INTO sessions(id,name,"proxyUrl","ownerTeamLeaderId") VALUES ($1,$2,$3,$4)',
        ['s', 'session', 'http://fixture.invalid:8080', 'tenant']);
      await a.transaction(m => migration.up(m.queryRunner!));
      expect(await a.query('SELECT * FROM sessions')).toEqual([expect.objectContaining({ id: 's', proxyUrl: 'http://fixture.invalid:8080', ownerTeamLeaderId: 'tenant', assignedProxyId: null, lifecycleIntent: 'UNSPECIFIED', everStarted: null })]);
      const proxyId = randomUUID();
      await expect(a.query('UPDATE sessions SET "assignedProxyId"=$1', [proxyId])).rejects.toThrow();
      await a.query('INSERT INTO proxies (id,name,scheme,host,port) VALUES ($1,$2,$3,$4,$5)', [proxyId, 'p', 'http', 'fixture.invalid', 8080]);
      await a.query('UPDATE sessions SET "assignedProxyId"=$1', [proxyId]);
      await expect(a.query('DELETE FROM proxies')).rejects.toThrow();
      // Hold the first transaction while the second independent pool waits for the advisory lock.
      let announce!: () => void;
      let release!: () => void;
      const entered = new Promise<void>(r => { announce = r; });
      const hold = new Promise<void>(r => { release = r; });
      const order: string[] = [];
      const first = withProxyMutationTransaction(a, async manager => {
        order.push('first'); announce(); await hold;
        await manager.query('UPDATE sessions SET "proxyConfigVersion"="proxyConfigVersion"+1');
      });
      await entered;
      const second = withProxyMutationTransaction(b, async manager => {
        order.push('second');
        await manager.query('UPDATE sessions SET "proxyConfigVersion"="proxyConfigVersion"+1');
      });
      try {
        await new Promise(r => setTimeout(r, 50));
        expect(order).toEqual(['first']);
      } finally { release(); await Promise.all([first, second]); }
      expect(order).toEqual(['first', 'second']);
      expect(await a.query('SELECT "proxyConfigVersion" FROM sessions')).toEqual([{ proxyConfigVersion: 2 }]);
      await expect(a.transaction(m => migration.down(m.queryRunner!))).rejects.toThrow('PROXY_DOWNGRADE_REQUIRES_EMPTY_SCHEMA');

      await a.query(`UPDATE sessions SET "lifecycleIntent" = 'STOP', "everStarted" = TRUE, "nodeId" = 'owner',
        "claimedAt" = $1, "leaseExpiresAt" = $2, phone = '123' WHERE id = 's'`,
      [new Date(), new Date(Date.now() + 300_000)]);
      const operationId = randomUUID();
      const jobId = randomUUID();
      await a.getRepository(ProxyOperation).insert({
        id: operationId, type: 'ADMIN_ASSIGN', actorId: 'admin', endpointScope: 'single', affectedCount: 1,
      });
      await a.getRepository(ProxyReconfigurationJob).insert({
        id: jobId, operationId, sessionId: 's', desiredProxyConfigVersion: 2, desiredLifecycleGeneration: 0,
        reason: 'ADMIN_ASSIGN', action: 'KEEP_STOPPED', retirementRequired: true,
      });
      const worker = new ProxyJobStoreService(a);
      const peer = new ProxyJobStoreService(b);
      expect((await worker.due('owner', 1)).map(job => job.id)).toEqual([jobId]);
      const lease = (await worker.claim(jobId, 'owner'))!;
      expect(await peer.claim(jobId, 'owner')).toBeNull();
      const attempt = `baileys:${randomUUID()}`;
      await worker.bindLiveStop(lease, 's', attempt);
      await expect(peer.completeLiveStop({ ...lease, token: randomUUID() }, 's', attempt)).rejects.toMatchObject({
        response: { code: 'PROXY_JOB_LEASE_LOST' },
      });
      await expect(worker.completeLiveStop(lease, 's', attempt)).resolves.toEqual({
        operationId, proxyId: undefined, sessionId: 's',
      });
      expect(await b.getRepository(Session).findOneByOrFail({ id: 's' })).toMatchObject({
        status: 'disconnected', phone: '123', assignedProxyId: proxyId,
      });
      await a.getRepository(Session).update('s', { proxyUrl: null });
      const registry = new ProxyRegistryService(b, new ProxySecretService(new ConfigService()));
      const contexts = {reserve:() => () => {},capture:() => ({support:() => 'verified'}),
        assertCurrent:() => {}} as unknown as ProxyAllocationContextService;
      const resolver = new ProxyResolverService(b,registry,contexts);
      await expect(resolver.prepareUserStart('s', 'owner')).rejects.toMatchObject({
        response: { code: 'PROXY_REFERENCE_UNAVAILABLE' },
      });
      await a.getRepository(Proxy).update(proxyId, { status: 'DEPLOYED', capacity: 1, deployedAt: new Date() });
      await resolver.prepareUserStart('s', 'owner');
      expect(await resolver.resolve('s')).toMatchObject({
        proxyId, lifecycleIntent: 'RUN', lifecycleGeneration: 1, proxyConfigVersion: 2,
      });

      const deleting = new ProxyReconfigurationService(b,registry,contexts);
      const fromPeer = new ProxyReconfigurationService(a,registry,contexts);
      const requests = await Promise.all([deleting.deleteProxy(proxyId,'admin'),fromPeer.deleteProxy(proxyId,'peer')]);
      expect(requests.filter(request => request.replayed)).toHaveLength(1);
      const deletion = requests[0].response;
      expect(requests[1].response.id).toBe(deletion.id);
      expect(await a.getRepository(Proxy).findOneByOrFail({id:proxyId})).toMatchObject({status:'DELETING'});
      const deletionJob = await a.getRepository(ProxyReconfigurationJob).findOneByOrFail({operationId:deletion.id});
      const deletionLease = (await worker.claim(deletionJob.id,'owner'))!;
      await worker.bindLiveStop(deletionLease,'s',attempt);
      await worker.completeLiveStop(deletionLease,'s',attempt);
      expect(await b.getRepository(Proxy).findOneBy({id:proxyId})).toBeNull();
      expect(await deleting.deleteProxy(proxyId,'admin')).toMatchObject({
        replayed:true,response:{id:deletion.id,status:'COMPLETED',affectedCount:1},
      });
      expect(await b.getRepository(Session).findOneByOrFail({id:'s'})).toMatchObject({
        assignedProxyId:null,lifecycleIntent:'STOP',phone:'123',
      });
    } finally {
      if (b.isInitialized) await b.destroy();
      if (a.isInitialized) await a.destroy();
      if (admin.isInitialized) {
        try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
        finally { await admin.destroy(); }
      }
    }
  }, 30_000);
});
