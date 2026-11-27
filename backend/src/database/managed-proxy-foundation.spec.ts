import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { AddManagedProxyFoundation1789614000000 } from './migrations/1789614000000-AddManagedProxyFoundation';
import { withProxyMutationTransaction } from '../modules/proxy/proxy-allocation-lock';

/** Actual migration SQL on the repository's driver. The legacy table is intentionally minimal. */
describe('managed proxy foundation / SQLite', () => {
  let ds: DataSource;
  const migration = new AddManagedProxyFoundation1789614000000();
  const legacyId = randomUUID();
  const proxyId = randomUUID();
  const operationId = randomUUID();
  const jobId = randomUUID();
  async function migrate(direction: 'up' | 'down') {
    await ds.transaction(manager => migration[direction](manager.queryRunner!));
  }
  beforeEach(async () => {
    ds = await new DataSource({ type: 'better-sqlite3', database: ':memory:', synchronize: false }).initialize();
    await ds.query('PRAGMA foreign_keys=ON');
    await ds.query('CREATE TABLE sessions (id varchar PRIMARY KEY NOT NULL, name text UNIQUE NOT NULL, "proxyUrl" text, "proxyType" text, "ownerTeamLeaderId" text, "nodeId" text)');
    await ds.query('CREATE TABLE child (id integer PRIMARY KEY, "sessionId" varchar REFERENCES sessions(id) ON DELETE CASCADE)');
    await ds.query('CREATE TABLE touched (id varchar)');
    await ds.query('CREATE TRIGGER session_update AFTER UPDATE ON sessions BEGIN INSERT INTO touched VALUES (NEW.id); END');
    await ds.query('CREATE INDEX legacy_owner ON sessions ("ownerTeamLeaderId")');
    await ds.query('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)', [legacyId, 'legacy', 'http://test:fixture@proxy.invalid:8080', 'http', 'tenant', 'owner']);
    await ds.query('INSERT INTO child VALUES (1, ?)', [legacyId]);
    await migrate('up');
  });
  afterEach(async () => { if (ds?.isInitialized) await ds.destroy(); });
  async function insertProxy() {
    await ds.query('INSERT INTO proxies (id,name,scheme,host,port) VALUES (?,?,?,?,?)', [proxyId, 'p', 'http', 'proxy.invalid', 8080]);
  }
  it('preserves legacy row, owner, URL, inbound FK, trigger and index; defaults intent to unknown', async () => {
    const [row] = await ds.query('SELECT * FROM sessions');
    expect(row).toMatchObject({ id: legacyId, proxyUrl: 'http://test:fixture@proxy.invalid:8080', ownerTeamLeaderId: 'tenant', nodeId: 'owner', assignedProxyId: null, proxyConfigVersion: 0, lifecycleIntent: 'UNSPECIFIED', lifecycleGeneration: 0, everStarted: null, legacyProxySecretRequired: 0 });
    expect(await ds.query('SELECT * FROM child')).toHaveLength(1);
    expect(await ds.query("SELECT name FROM sqlite_master WHERE name IN ('legacy_owner','session_update')")).toHaveLength(2);
    expect(await ds.query('PRAGMA foreign_key_check')).toEqual([]);
  });
  it('restricts proxy deletion and rejects dangling assignments, invalid capacity and generations', async () => {
    await expect(ds.query('UPDATE sessions SET "assignedProxyId"=?', [proxyId])).rejects.toThrow();
    await insertProxy();
    await expect(ds.query('UPDATE proxies SET capacity=0')).rejects.toThrow();
    await expect(ds.query("UPDATE proxies SET status='DEPLOYED'")).rejects.toThrow();
    await expect(ds.query('UPDATE sessions SET "lifecycleGeneration"=-1')).rejects.toThrow();
    await ds.query('UPDATE sessions SET "assignedProxyId"=?', [proxyId]);
    await expect(ds.query('DELETE FROM proxies')).rejects.toThrow();
    await ds.query('UPDATE sessions SET "assignedProxyId"=NULL');
    await ds.query('DELETE FROM proxies');
    expect(await ds.query('SELECT id FROM sessions')).toEqual([{ id: legacyId }]);
  });
  it('retains operation and job identity independent of session deletion', async () => {
    await ds.query("INSERT INTO proxy_operations (id,type,\"actorId\",\"endpointScope\",\"idempotencyKey\",\"payloadHash\") VALUES (?,'PROXY_DELETE','a','delete','key','hash')", [operationId]);
    const addJob = (id: string) => ds.query(`INSERT INTO proxy_reconfiguration_jobs (id,"operationId","sessionId","desiredProxyConfigVersion","desiredLifecycleGeneration",reason,action) VALUES (?,?,?,1,1,'PROXY_DELETE','STOP_ONLY')`, [id, operationId, legacyId]);
    await addJob(jobId);
    await expect(addJob(randomUUID())).rejects.toThrow();
    await expect(ds.query('DELETE FROM proxy_operations')).rejects.toThrow();
    await ds.query('DELETE FROM sessions');
    expect(await ds.query('SELECT id FROM proxy_reconfiguration_jobs')).toEqual([{ id: jobId }]);
    await expect(migrate('down')).rejects.toThrow('PROXY_DOWNGRADE_REQUIRES_EMPTY_SCHEMA');
  });
  it('refuses rollback after durable STOP, permits empty rollback, preserves dependent data', async () => {
    await ds.query("UPDATE sessions SET \"lifecycleIntent\"='STOP'");
    await expect(migrate('down')).rejects.toThrow('PROXY_DOWNGRADE_REQUIRES_EMPTY_SCHEMA');
    await ds.query("UPDATE sessions SET \"lifecycleIntent\"='UNSPECIFIED'");
    await migrate('down');
    expect(await ds.query('SELECT * FROM child')).toHaveLength(1);
    expect(await ds.query('PRAGMA foreign_key_check')).toEqual([]);
    const columns = await ds.query('PRAGMA table_info(sessions)');
    expect(columns.map((row: { name: string }) => row.name)).not.toContain('assignedProxyId');
    expect(await ds.query("SELECT name FROM sqlite_master WHERE name IN ('legacy_owner','session_update')")).toHaveLength(2);
  });
  it('serializes participating mutations and rolls back callback failure without replay', async () => {
    const order: number[] = [];
    await Promise.all([1,2,3].map(i => withProxyMutationTransaction(ds, async manager => {
      order.push(i);
      await manager.query('UPDATE sessions SET "proxyConfigVersion"="proxyConfigVersion"+1');
      await Promise.resolve();
    })));
    expect(order).toEqual([1,2,3]);
    await expect(withProxyMutationTransaction(ds, async manager => {
      await manager.query('UPDATE sessions SET "proxyConfigVersion"=99');
      throw new Error('fixture');
    })).rejects.toThrow('fixture');
    expect(await ds.query('SELECT "proxyConfigVersion" FROM sessions')).toEqual([{ proxyConfigVersion: 3 }]);
    await expect(withProxyMutationTransaction(ds, () => withProxyMutationTransaction(ds, async () => undefined))).rejects.toThrow('PROXY_NESTED_TRANSACTION');
  });
});
