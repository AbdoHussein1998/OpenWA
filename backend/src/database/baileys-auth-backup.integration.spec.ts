import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource, type DataSourceOptions } from 'typeorm';
import { Session } from '../modules/session/entities/session.entity';
import { loadDataEntities } from './data-entities';
import { MAIN_ENTITIES } from './main-entities';
import { loadMigrationFiles } from './migration-files';
import { exportBaileysAuthBackup, prepareBaileysAuthRestore } from './baileys-auth-backup';
import { openAuthBackup, sealAuthBackup } from './authenticated-backup-file';

const settings = { engineVersion: '7.0.0-rc14', key: Buffer.alloc(32, 42),
  confirmation: 'OFFLINE_ALL_WRITERS_AND_RUNTIME_OWNERS_STOPPED' };

(process.platform === 'linux' && process.env.DATABASE_TYPE !== 'postgres' ? describe : describe.skip)
('offline Baileys authentication backup on the complete SQLite chains', () => {
  it('stages main, data and matching auth together, and cleans up a failed staged restore', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openwa-auth-volume-'));
    const base = { type: 'better-sqlite3' as const, synchronize: false, logging: false };
    const dataOptions: DataSourceOptions = { ...base, database: join(root, 'source-data.sqlite'),
      entities: loadDataEntities(), migrations: loadMigrationFiles('data') };
    const mainOptions: DataSourceOptions = { ...base, database: join(root, 'source-main.sqlite'),
      entities: MAIN_ENTITIES, migrations: loadMigrationFiles('main') };
    const source = new DataSource(dataOptions);
    const main = new DataSource(mainOptions);
    const archive = join(root, 'backup');
    const restoreParent = join(root, 'detached');
    const sessionId = randomUUID();
    const principalId = randomUUID();
    const auth = JSON.stringify({ me: { id: '12345678:2@s.whatsapp.net' }, synthetic: true });
    try {
      await source.initialize();
      await main.initialize();
      await source.runMigrations({ transaction: 'all' });
      await main.runMigrations({ transaction: 'all' });
      await source.getRepository(Session).insert({ id: sessionId, name: 'fixture', phone: '12345678' });
      await main.query('INSERT INTO api_keys (id, name, "keyHash", "keyPrefix") VALUES (?, ?, ?, ?)',
        [principalId, 'fixture', 'b'.repeat(64), 'fixture']);
      await mkdir(join(root, 'auth'), { mode: 0o700 });
      await mkdir(join(root, 'auth', 'fixture'), { mode: 0o700 });
      await mkdir(restoreParent, { mode: 0o700 });
      await writeFile(join(root, 'auth', 'fixture', 'creds.json'), auth, { mode: 0o600 });
      await exportBaileysAuthBackup(source, main, join(root, 'auth'), archive, settings);

      await expect(prepareBaileysAuthRestore(dataOptions, mainOptions, archive, restoreParent, {
        ...settings, engineVersion: '99.0.0',
      })).rejects.toThrow('PROXY_BACKUP_AUTH_ENGINE_MISMATCH');
      const input = JSON.parse(openAuthBackup(await readFile(archive), settings.key).toString('utf8'));
      input.dataMigrations = [];
      const invalid = join(root, 'wrong-schema');
      await writeFile(invalid, sealAuthBackup(Buffer.from(JSON.stringify(input)), settings.key), { mode: 0o600 });
      await expect(prepareBaileysAuthRestore(dataOptions, mainOptions, invalid, restoreParent, settings))
        .rejects.toThrow('PROXY_BACKUP_AUTH_MIGRATION_MISMATCH');
      expect(await readdir(restoreParent)).toEqual([]);

      const restored = await prepareBaileysAuthRestore(dataOptions, mainOptions, archive, restoreParent, settings);
      expect(await readFile(join(restored, 'baileys', 'fixture', 'creds.json'), 'utf8')).toBe(auth);
      const targetData = new DataSource({ ...dataOptions, database: join(restored, 'data.sqlite') } as DataSourceOptions);
      const targetMain = new DataSource({ ...mainOptions, database: join(restored, 'main.sqlite') } as DataSourceOptions);
      try {
        await targetData.initialize();
        await targetMain.initialize();
        expect(await targetData.getRepository(Session).findOneByOrFail({ id: sessionId })).toMatchObject({
          lifecycleIntent: 'STOP', nodeId: null, everStarted: null, phone: '12345678',
        });
        expect(await targetMain.query('SELECT id FROM api_keys')).toEqual([{ id: principalId }]);
      } finally {
        if (targetMain.isInitialized) await targetMain.destroy();
        if (targetData.isInitialized) await targetData.destroy();
      }
    } finally {
      if (main.isInitialized) await main.destroy();
      if (source.isInitialized) await source.destroy();
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
