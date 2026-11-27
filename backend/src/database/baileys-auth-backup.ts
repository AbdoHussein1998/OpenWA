import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DataSource, type DataSourceOptions } from 'typeorm';
import { captureBaileysAuth, stageBaileysAuth, validateBaileysAuth } from '../engine/builtin/baileys/baileys-auth-snapshot';
import { exportPortableBackup, restorePortableBackup, validatePortableBackup } from '../modules/infra/proxy-backup-v2';
import { object, requireBackup } from '../modules/infra/proxy-backup-v2.policy';
import { AUTH_BACKUP_FILE_LIMIT, openAuthBackup, privateDirectory, publishEncryptedBackup,
  readBackupFile, sealAuthBackup, syncBackupDirectory, writeBackupFile } from './authenticated-backup-file';

type SqliteOptions = Extract<DataSourceOptions, { type: 'better-sqlite3' }>;
const MAX_MAIN_IMAGE = 16 * 1024 * 1024;
const MAX_DATA_IMAGE = 24 * 1024 * 1024;
const SQLITE_HEADER = Buffer.from('SQLite format 3\0');
const checkHash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const migrationNames = (source: DataSource) => source.migrations.map(m => m.name ?? m.constructor.name).sort();
const backupConfirmation = 'OFFLINE_ALL_WRITERS_AND_RUNTIME_OWNERS_STOPPED';

interface AuthBackupSettings {
  readonly confirmation: string;
  readonly engineVersion: string;
  readonly key: Buffer;
}

function requireSqlite(options: DataSourceOptions): asserts options is SqliteOptions {
  requireBackup(options.type === 'better-sqlite3' && options.synchronize === false && !options.logging,
    'PROXY_BACKUP_AUTH_SQLITE_REQUIRED');
}

function assertBackupSettings(settings: AuthBackupSettings): void {
  requireBackup(settings.confirmation === backupConfirmation, 'PROXY_BACKUP_OFFLINE_CONFIRMATION_REQUIRED');
  requireBackup(process.platform === 'linux' && /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(settings.engineVersion),
    'PROXY_BACKUP_AUTH_ENGINE_UNSUPPORTED');
}

async function assertMigrated(source: DataSource): Promise<string[]> {
  const expected = migrationNames(source);
  const applied = (await source.query('SELECT name FROM migrations ORDER BY name') as Array<{ name: string }>)
    .map(row => row.name).sort();
  requireBackup(expected.length > 0 && JSON.stringify(expected) === JSON.stringify(applied),
    'PROXY_BACKUP_AUTH_MIGRATION_MISMATCH');
  return expected;
}

async function assertDatabaseSize(source: DataSource, limit: number): Promise<void> {
  const pages = (await source.query('PRAGMA page_count'))[0]?.page_count;
  const pageSize = (await source.query('PRAGMA page_size'))[0]?.page_size;
  requireBackup(Number.isSafeInteger(pages) && pages > 0 && Number.isSafeInteger(pageSize) &&
    pageSize > 0 && pages * pageSize <= limit, 'PROXY_BACKUP_FILE_TOO_LARGE');
}

export async function exportBaileysAuthBackup(data: DataSource, main: DataSource, authRoot: string,
  destination: string, settings: AuthBackupSettings): Promise<void> {
  assertBackupSettings(settings);
  requireSqlite(data.options);
  requireSqlite(main.options);
  const [dataMigrations, mainMigrations] = await Promise.all([assertMigrated(data), assertMigrated(main)]);
  await assertDatabaseSize(data, MAX_DATA_IMAGE);
  await assertDatabaseSize(main, MAX_MAIN_IMAGE);
  const database = await exportPortableBackup(data, settings.confirmation);
  const auth = await captureBaileysAuth(authRoot, database.tables.sessions);
  // The main database is captured directly from SQLite's consistent serialization API.
  // Only the encrypted container is ever written during export.
  const { databaseConnection: connection } = main.driver as unknown as {
    databaseConnection: { serialize(): Buffer };
  };
  const image = connection.serialize();
  let payload: Buffer | undefined;
  try {
    requireBackup(image.length <= MAX_MAIN_IMAGE && image.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER),
      'PROXY_BACKUP_AUTH_MAIN_IMAGE_INVALID');
    payload = Buffer.from(JSON.stringify({
      version: 3, engine: 'baileys', engineVersion: settings.engineVersion, authFormat: 'multi-file-auth-v1',
      dataMigrations, mainMigrations, database, auth, main: { bytes: image.toString('base64'), sha256: checkHash(image) },
    }));
    await publishEncryptedBackup(destination, sealAuthBackup(payload, settings.key));
  } finally {
    image.fill(0);
    payload?.fill(0);
  }
}

/** Import to a detached, newly published directory. There is no production database
 * replacement or session activation in this command. The existing v2 import keeps STOP. */
export async function prepareBaileysAuthRestore(dataOptions: DataSourceOptions, mainOptions: DataSourceOptions,
  archive: string, parent: string, settings: AuthBackupSettings): Promise<string> {
  assertBackupSettings(settings);
  requireSqlite(dataOptions);
  requireSqlite(mainOptions);
  await privateDirectory(parent);
  const encrypted = await readBackupFile(archive, AUTH_BACKUP_FILE_LIMIT);
  const bytes = openAuthBackup(encrypted, settings.key);
  let input: unknown;
  try { input = JSON.parse(bytes.toString('utf8')); }
  finally { bytes.fill(0); }
  requireBackup(object(input) && input.version === 3 && input.engine === 'baileys' &&
    input.authFormat === 'multi-file-auth-v1' && input.engineVersion === settings.engineVersion,
    'PROXY_BACKUP_AUTH_ENGINE_MISMATCH');
  const database = validatePortableBackup(input.database);
  validateBaileysAuth(input.auth, database.tables.sessions);
  requireBackup(object(input.main) && typeof input.main.bytes === 'string' &&
    input.main.bytes.length <= Math.ceil(MAX_MAIN_IMAGE / 3) * 4, 'PROXY_BACKUP_AUTH_MAIN_IMAGE_INVALID');
  const image = Buffer.from(input.main.bytes, 'base64');
  let stage: string | undefined;
  try {
    requireBackup(image.length <= MAX_MAIN_IMAGE && image.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER) &&
      image.toString('base64') === input.main.bytes && checkHash(image) === input.main.sha256,
      'PROXY_BACKUP_AUTH_MAIN_IMAGE_INVALID');
    stage = await mkdtemp(join(parent, '.openwa-restore-'));
    const mainFile = join(stage, 'main.sqlite');
    const dataFile = join(stage, 'data.sqlite');
    const main = new DataSource({ ...mainOptions, database: mainFile, migrationsRun: false });
    const data = new DataSource({ ...dataOptions, database: dataFile, migrationsRun: false });
    await writeBackupFile(mainFile, image);
    await writeBackupFile(dataFile, Buffer.alloc(0));
    try {
      await main.initialize();
      await data.initialize();
      requireBackup(JSON.stringify(await assertMigrated(main)) === JSON.stringify(input.mainMigrations) &&
        JSON.stringify(migrationNames(data)) === JSON.stringify(input.dataMigrations),
        'PROXY_BACKUP_AUTH_MIGRATION_MISMATCH');
      const integrity = await main.query('PRAGMA integrity_check');
      requireBackup(integrity.length === 1 && integrity[0].integrity_check === 'ok' &&
        (await main.query('PRAGMA foreign_key_check')).length === 0, 'PROXY_BACKUP_AUTH_MAIN_IMAGE_INVALID');
      await data.runMigrations({ transaction: 'all' });
      await restorePortableBackup(data, settings.confirmation, database);
    } finally {
      const closed = await Promise.allSettled([data, main].filter(source => source.isInitialized).map(source => source.destroy()));
      requireBackup(closed.every(result => result.status === 'fulfilled'), 'PROXY_BACKUP_AUTH_STAGE_CLOSE_FAILED');
    }
    await stageBaileysAuth(join(stage, 'baileys'), input.auth);
    await syncBackupDirectory(stage);
    const published = join(parent, `openwa-restore-${randomUUID()}`);
    // A generated destination in the private parent avoids replacement of any app-owned path.
    await rename(stage, published);
    stage = undefined;
    await syncBackupDirectory(parent);
    return published;
  } finally {
    image.fill(0);
    if (stage) await rm(stage, { recursive: true, force: true });
  }
}
