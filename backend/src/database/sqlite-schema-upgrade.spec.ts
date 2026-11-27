import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { loadDataEntities } from './data-entities';
import { MAIN_ENTITIES } from './main-entities';
import { loadMigrationFiles } from './migration-files';
import { auditSqliteProxySchema } from './proxy-schema-audit';
import { Session } from '../modules/session/entities/session.entity';

(process.env.DATABASE_TYPE === 'postgres' ? describe.skip : describe)('SQLite migration-managed upgrade', () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'openwa-schema-upgrade-')); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it('adopts a synchronize-created main database without losing the existing key', async () => {
    const database = join(root, 'main.sqlite');
    const options = { type: 'better-sqlite3' as const, database, entities: MAIN_ENTITIES, logging: false };
    const old = new DataSource({ ...options, synchronize: true });
    const id = randomUUID();
    await old.initialize();
    try {
      await old.query('INSERT INTO api_keys (id, name, "keyHash", "keyPrefix") VALUES (?, ?, ?, ?)',
        [id, 'schema fixture', 'a'.repeat(64), 'fixture']);
    } finally { await old.destroy(); }
    const migrated = new DataSource({ ...options, synchronize: false, migrations: loadMigrationFiles('main') });
    await migrated.initialize();
    try {
      await migrated.runMigrations({ transaction: 'all' });
      expect(await migrated.showMigrations()).toBe(false);
      expect(await migrated.query('SELECT id FROM api_keys')).toEqual([{ id }]);
      expect(await migrated.query('PRAGMA foreign_key_check')).toEqual([]);
    } finally { await migrated.destroy(); }
  });

  it('upgrades a pre-proxy data database and preserves the row and proxy constraints', async () => {
    const database = join(root, 'data.sqlite');
    const migrations = loadMigrationFiles('data');
    const options = { type: 'better-sqlite3' as const, database, entities: loadDataEntities(), synchronize: false };
    const proxyFoundation = migrations.findIndex(file => file.endsWith('/1789614000000-AddManagedProxyFoundation.ts'));
    expect(proxyFoundation).toBeGreaterThan(0);
    const old = new DataSource({ ...options, migrations: migrations.slice(0, proxyFoundation) });
    const id = randomUUID();
    await old.initialize();
    try {
      await old.runMigrations({ transaction: 'all' });
      await old.query('INSERT INTO sessions(id, name, phone) VALUES (?, ?, ?)', [id, 'retained', '12345678']);
    } finally { await old.destroy(); }
    const migrated = new DataSource({ ...options, migrations });
    await migrated.initialize();
    try {
      await migrated.runMigrations({ transaction: 'all' });
      expect(await migrated.getRepository(Session).findOneByOrFail({ id })).toMatchObject({ name: 'retained', phone: '12345678' });
      const { databaseConnection } = migrated.driver as unknown as {
        databaseConnection: { prepare(sql: string): { all(): Record<string, unknown>[] } };
      };
      expect(auditSqliteProxySchema({ all: sql => databaseConnection.prepare(sql).all() })).toEqual([]);
      expect(await migrated.query('PRAGMA foreign_key_check')).toEqual([]);
    } finally { await migrated.destroy(); }
  });
});
