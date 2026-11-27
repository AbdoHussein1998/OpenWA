import { randomUUID } from 'node:crypto';
import { DataSource, type DataSourceOptions } from 'typeorm';
import { createBootDataSource } from '../../database/pg-boot-migrations';
import { loadMigrationFiles } from '../../database/migration-files';
import { loadDataEntities } from '../../database/data-entities';
import { exportPortableBackup, restorePortableBackup } from './proxy-backup-v2';
import { Session } from '../session/entities/session.entity';
import { Message } from '../message/entities/message.entity';

const confirmation = 'OFFLINE_ALL_WRITERS_AND_RUNTIME_OWNERS_STOPPED';

(process.env.DATABASE_TYPE === 'postgres' ? describe : describe.skip)('portable backup on PostgreSQL', () => {
  it('round-trips the full migrated schema without altering the generated search column', async () => {
    const connection = {
      type: 'postgres' as const, host: process.env.DATABASE_HOST || 'localhost',
      port: Number(process.env.DATABASE_PORT || 5432), username: process.env.DATABASE_USERNAME || 'al-hakim',
      password: process.env.DATABASE_PASSWORD || 'al-hakim', database: process.env.DATABASE_NAME || 'al-hakim',
      synchronize: false, logging: false,
    };
    const prefix = `backup_${randomUUID().replace(/-/g, '')}`;
    const sourceSchema = `${prefix}_source`;
    const targetSchema = `${prefix}_target`;
    const admin = new DataSource(connection);
    const options = (schema: string): DataSourceOptions => ({
      ...connection, schema, entities: loadDataEntities(), migrations: loadMigrationFiles('data'),
      extra: { options: `-c search_path=${schema},public` },
    });
    let source: DataSource | undefined;
    let target: DataSource | undefined;
    await admin.initialize();
    try {
      await admin.query(`CREATE SCHEMA "${sourceSchema}"`);
      await admin.query(`CREATE SCHEMA "${targetSchema}"`);
      source = await createBootDataSource(options(sourceSchema));
      target = await createBootDataSource(options(targetSchema));
      const id = randomUUID();
      await source.getRepository(Session).insert({ id, name: 'backup-fixture', phone: '12345678' });
      await source.getRepository(Message).insert({
        sessionId: id, chatId: '12345678@c.us', from: '12345678@c.us', to: '87654321@c.us', body: 'retained fixture',
      });

      const backup = await exportPortableBackup(source, confirmation);
      await restorePortableBackup(target, confirmation, backup);
      expect(await target.getRepository(Session).findOneByOrFail({ id })).toMatchObject({
        phone: '12345678', lifecycleIntent: 'STOP', nodeId: null, everStarted: null,
      });
      const search = await target.query(`SELECT data_type, is_generated FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'messages' AND column_name = 'body_ts'`, [targetSchema]);
      expect(search).toEqual([{ data_type: 'tsvector', is_generated: 'ALWAYS' }]);
      expect(await target.query(`SELECT body_ts @@ plainto_tsquery('simple', 'retained') AS matched FROM messages`))
        .toEqual([{ matched: true }]);
      await expect(restorePortableBackup(target, confirmation, backup)).rejects.toThrow('PROXY_BACKUP_TARGET_NOT_EMPTY');
    } finally {
      await source?.destroy();
      await target?.destroy();
      try {
        await admin.query(`DROP SCHEMA IF EXISTS "${sourceSchema}" CASCADE`);
        await admin.query(`DROP SCHEMA IF EXISTS "${targetSchema}" CASCADE`);
      } finally { await admin.destroy(); }
    }
  }, 120_000);
});
