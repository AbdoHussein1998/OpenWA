import { DataSource } from 'typeorm';
import { loadMigrationFiles } from './migration-files';
import { loadDataEntities } from './data-entities';
import { auditSqliteProxySchema } from './proxy-schema-audit';
import { EnsurePrimaryAdminIndex1794877200000 } from './migrations-main/1794877200000-EnsurePrimaryAdminIndex';

(process.env.DATABASE_TYPE === 'postgres' ? describe.skip : describe)('proxy schema catalog / migration chain', () => {
  it('checks the complete real SQLite migration chain independently of ORM synchronize', async () => {
    const ds = new DataSource({type:'better-sqlite3',database:':memory:',entities:loadDataEntities(),migrations:loadMigrationFiles('data'),synchronize:false});
    await ds.initialize();
    try {
      await ds.runMigrations({transaction:'all'});
      const db = (ds.driver as unknown as {databaseConnection:{prepare(sql:string):{all():Record<string,unknown>[]}}}).databaseConnection;
      const reader = {all:(sql:string)=>db.prepare(sql).all()};
      expect(auditSqliteProxySchema(reader)).toEqual([]);
      await ds.query('DROP INDEX "UQ_runtime_attempt_open"');
      expect(auditSqliteProxySchema(reader)).toContain('INDEX:UQ_runtime_attempt_open');
    } finally { await ds.destroy(); }
  }, 60000);
});

describe('main primary admin index repair', () => {
  it('repairs a preexisting column without replacing rows or indexes', async () => {
    const ds = new DataSource({type:'better-sqlite3',database:':memory:',synchronize:false});
    await ds.initialize();
    try {
      await ds.query('CREATE TABLE api_keys (id varchar PRIMARY KEY, "isPrimaryAdminKey" boolean NOT NULL DEFAULT 0)');
      await ds.query("INSERT INTO api_keys VALUES ('fixture',1)");
      const migration = new EnsurePrimaryAdminIndex1794877200000();
      await ds.transaction(m=>migration.up(m.queryRunner!));
      await ds.transaction(m=>migration.up(m.queryRunner!));
      expect(await ds.query('SELECT * FROM api_keys')).toEqual([{id:'fixture',isPrimaryAdminKey:1}]);
      expect(await ds.query('PRAGMA index_info("IDX_api_keys_isPrimaryAdminKey")')).toEqual([expect.objectContaining({name:'isPrimaryAdminKey'})]);
    } finally { await ds.destroy(); }
  });
});
