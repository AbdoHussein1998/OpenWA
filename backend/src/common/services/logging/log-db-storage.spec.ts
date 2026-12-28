import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { DataSource } from 'typeorm';
import { loadDataEntities } from '../../../database/data-entities';
import { loadMigrationFiles } from '../../../database/migration-files';
import { LogArchiveService } from './log-archive.service';
import { parseHotQuery } from './log-hot-query';
import { LogHotStorageService } from './log-hot-storage.service';
import { backfillLegacyHotSqlite } from './log-legacy-backfill';
import { ensureLogPgCronJob } from './log-pg-cron';
import { bindPlaceholders, pgSchemaName, quoteIdent } from './log-sql.helper';
import { applicationLogWriter } from './log-writer';
import { getDbLogRetentionSettings } from './logging-settings';
import { newLogSegment } from './log-segment.manager';

describe('unified data-DB operational logging', () => {
  it('rewrites placeholders and validates SQL identifiers safely', () => {
    expect(bindPlaceholders('SELECT * FROM t WHERE a = ? AND b = ?', true)).toBe(
      'SELECT * FROM t WHERE a = $1 AND b = $2',
    );
    expect(bindPlaceholders('SELECT * FROM t WHERE a = ?', false)).toBe('SELECT * FROM t WHERE a = ?');
    expect(quoteIdent('log_events')).toBe('"log_events"');
    expect(() => quoteIdent('bad; DROP TABLE x')).toThrow(/invalid_sql_identifier/);
    expect(() =>
      pgSchemaName({ options: { type: 'postgres', schema: 'pg_internal' } } as unknown as DataSource),
    ).toThrow(/invalid_postgres_schema/);
  });

  it('registers pg_cron 6-month truncate job idempotently when available and falls back otherwise', async () => {
    const settings = getDbLogRetentionSettings({});

    const sqliteRes = await ensureLogPgCronJob(
      { options: { type: 'better-sqlite3' } } as unknown as DataSource,
      settings,
    );
    expect(sqliteRes.mode).toBe('rolling-delete');

    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const pgDs = {
      options: { type: 'postgres', schema: 'public' },
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes('pg_available_extensions')) return [{ installed_version: '1.6' }];
        if (sql.includes('shared_preload_libraries')) return [{ shared_preload_libraries: 'pg_cron' }];
        if (sql.includes('FROM cron.job')) return [];
        return [];
      }),
    } as unknown as DataSource;

    const okRes = await ensureLogPgCronJob(pgDs, settings);
    expect(okRes.mode).toBe('pg_cron');
    expect(okRes.registered).toBe(true);
    expect(okRes.schedule).toBe('0 0 1 */6 *');
    expect(queries.some(q => q.sql.includes('CREATE EXTENSION IF NOT EXISTS pg_cron'))).toBe(true);
    const scheduleCall = queries.find(q => q.sql.includes('cron.schedule'));
    expect(scheduleCall?.params?.[0]).toBe('al_hakim_log_truncate_6m');
    expect(String(scheduleCall?.params?.[2])).toContain('TRUNCATE TABLE');
    expect(String(scheduleCall?.params?.[2])).toContain('"public"."log_events"');
  });

  it('allows explicit query windows up to 6 months while keeping 24h default range', () => {
    const now = Date.parse('2026-12-23T12:00:00.000Z');
    const from = new Date(now - 90 * 86_400_000).toISOString();
    const to = new Date(now - 1000).toISOString();
    expect(() => parseHotQuery({ from, to }, 24, now)).toThrow();
    const q = parseHotQuery({ from, to }, 24, now, 180 * 24);
    expect(q.to - q.from).toBeGreaterThan(80 * 86_400_000);
  });

  it('ingests spool files, projects incidents, streams gzip archives, unlinks sealed files, and backfills legacy SQLite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openwa-log-db-'));
    const origDir = (applicationLogWriter as { directory: string }).directory;
    (applicationLogWriter as { directory: string }).directory = dir;

    const ds = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: loadDataEntities(),
      migrations: loadMigrationFiles('data'),
    });
    await ds.initialize();
    await ds.runMigrations({ transaction: 'all' });

    const hot = new LogHotStorageService(ds);
    const archives = new LogArchiveService(ds);

    try {
      const now = Date.now();
      const day = new Date(now).toISOString().slice(0, 10);
      const bootId = '11111111-1111-4111-8111-111111111111';
      const seg = newLogSegment(dir, day, 'testnode', bootId);
      const ev1 = {
        eventId: 'evt-trace-1',
        timestamp: new Date(now - 3000).toISOString(),
        schemaVersion: 2,
        sequenceNumber: 1,
        level: 'trace',
        component: 'Test',
        source: 'application',
        eventType: 'application.log',
        message: 'trace kept',
        instanceId: 'testnode',
        bootId,
      };
      const ev2 = {
        eventId: 'evt-fail-1',
        timestamp: new Date(now - 2000).toISOString(),
        schemaVersion: 2,
        sequenceNumber: 2,
        level: 'error',
        component: 'Engine',
        source: 'engine',
        eventType: 'session.engine.disconnection_confirmed',
        sessionId: 'sess-1',
        correlationId: 'corr-1',
        engineGenerationId: 'gen-1',
        message: 'disconnected',
        instanceId: 'testnode',
        bootId,
      };
      writeFileSync(seg.sealed, `${JSON.stringify(ev1)}\n${JSON.stringify(ev2)}\n`);

      // Even a sealed file must survive cleanup until its checkpoint is committed.
      await archives.runMaintenance();
      expect(existsSync(seg.sealed)).toBe(true);
      expect(await archives.listArchives(day)).toHaveLength(0);
      await hot.incidents.ensureProjectionRow();
      await hot.scanSpool(dir, now);
      // Scan again verifies idempotent EOF checkpointing without duplicates.
      await hot.scanSpool(dir, now);
      expect(await hot.incidents.project()).toBe(2);

      const page = await hot.search(parseHotQuery({ range: '24h', limit: '50' }, 24, now, 180 * 24));
      expect(page.events.map(e => e.eventId)).toEqual(['evt-fail-1', 'evt-trace-1']);

      const incidents = await hot.listIncidents({ limit: 10 });
      expect(incidents.incidents.length).toBe(1);
      expect(incidents.incidents[0].category).toBe('SESSION_DISCONNECTION');

      // Run archive maintenance: records log_archives row and unlinks sealed spool file.
      await archives.runMaintenance();
      expect(existsSync(seg.sealed)).toBe(false);
      const list = await archives.listArchives(day);
      expect(list.length).toBe(1);

      const chunks: Buffer[] = [];
      for await (const chunk of archives.compressedChunks(list[0].id)) chunks.push(chunk);
      const text = gunzipSync(Buffer.concat(chunks)).toString('utf8');
      expect(text).toContain('evt-trace-1');
      expect(text).toContain('evt-fail-1');

      // Legacy SQLite backfill test: imports rows and deletes sidecar file on success.
      const legacyPath = join(dir, 'application-logs.sqlite');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const BetterSqlite = require('better-sqlite3') as new (file: string) => {
        exec(sql: string): void;
        prepare(sql: string): { run(...args: unknown[]): void };
        close(): void;
      };
      const legacy = new BetterSqlite(legacyPath);
      legacy.exec(`
        CREATE TABLE log_events (
          row_id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, ts INTEGER NOT NULL,
          boot_id TEXT NOT NULL, sequence_no INTEGER NOT NULL, level TEXT NOT NULL, component TEXT,
          event_type TEXT, session_id TEXT, incident_id TEXT, correlation_id TEXT, request_id TEXT,
          operation_id TEXT, engine_generation_id TEXT, connection_attempt_id TEXT, browser_instance_id TEXT,
          provider_id TEXT, proxy_id TEXT, job_id TEXT, installation_id TEXT, error_code TEXT, status TEXT,
          record TEXT NOT NULL
        );
        CREATE TABLE log_ingestion_checkpoints (
          source_key TEXT PRIMARY KEY, day TEXT NOT NULL, byte_offset INTEGER NOT NULL,
          discarding INTEGER NOT NULL, invalid_count INTEGER NOT NULL, identity TEXT NOT NULL, complete INTEGER NOT NULL
        );
      `);
      const legacyEv = {
        eventId: 'evt-legacy-1',
        timestamp: new Date(now - 5000).toISOString(),
        level: 'debug',
        context: 'Legacy',
        source: 'application',
        message: 'from sqlite',
        instanceId: 'old',
        bootId: 'old-boot',
      };
      legacy
        .prepare(
          `INSERT INTO log_events (event_id,ts,boot_id,sequence_no,level,record) VALUES (?,?,?,?,?,?)`,
        )
        .run('evt-legacy-1', now - 5000, 'old-boot', 1, 'debug', JSON.stringify(legacyEv));
      legacy.close();

      const backfill = await backfillLegacyHotSqlite(ds, legacyPath);
      expect(backfill.found).toBe(true);
      expect(backfill.migratedEvents).toBe(1);
      expect(backfill.removed).toBe(true);
      expect(backfill.error).toBeNull();
      expect(existsSync(legacyPath)).toBe(false);
      expect(await hot.eventDetail('evt-legacy-1', now)).toEqual(expect.objectContaining({ eventId: 'evt-legacy-1' }));
    } finally {
      hot.onModuleDestroy();
      await archives.onModuleDestroy();
      (applicationLogWriter as { directory: string }).directory = origDir;
      await ds.destroy();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
