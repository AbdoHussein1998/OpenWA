import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { DataSource } from 'typeorm';
import { loadDataEntities } from '../../../database/data-entities';
import { loadMigrationFiles } from '../../../database/migration-files';
import { LogHotStorageService } from './log-hot-storage.service';
import { applicationLogWriter as writer } from './log-writer';
import { LogStream } from './log-stream';
import { newLogSegment } from './log-segment.manager';
import { basename } from 'node:path';

async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await wait(10);
  }
  throw Error('delivery timeout');
}

it('coalesces offsets, waits for commit and reconnects after ingest failure', async () => {
  let fail = true;
  const ingest = jest.fn(async (_name: string, offset: number) => {
    if (fail) throw Error('offline');
    return offset;
  });
  const recover = jest.fn();
  const stream = new LogStream(ingest, recover);
  const name = basename(newLogSegment('.', '2026-12-23', 'test', '11111111-1111-4111-8111-111111111111').open);
  try {
    stream.start();
    await until(() => stream.connected);
    stream.append(name, 10, 10, 'error');
    await until(() => stream.status().reconnects === 1);
    expect(stream.status().lastAckAt).toBeNull();
    fail = false;
    await until(() => stream.connected);
    stream.append(name, 20, 10, 'info');
    stream.append(name, 30, 10, 'error');
    await until(() => !!stream.status().lastAckAt);
    expect(ingest).toHaveBeenCalledTimes(2);
    expect(ingest).toHaveBeenLastCalledWith(name, 30);
    expect(recover).toHaveBeenCalled();
  } finally {
    stream.close();
  }
});

it('commits active segments without polling, deduplicates replay and drains teardown records', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'log-stream-'));
  const mutable = writer as { directory: string };
  const original = writer.directory;
  mutable.directory = dir;
  const ds = new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    entities: loadDataEntities(),
    migrations: loadMigrationFiles('data'),
  });
  const hot = new LogHotStorageService(ds);
  const scan = jest.spyOn(hot, 'scanSpool');
  const emit = (id: string) =>
    writer.write({
      eventId: id,
      timestamp: new Date().toISOString(),
      level: 'info',
      context: 'Test',
      source: 'application',
      instanceId: writer.instanceId,
      bootId: writer.bootId,
      message: 'test',
      sequenceNumber: 1,
    } as Parameters<typeof writer.write>[0]);
  try {
    await ds.initialize();
    await ds.runMigrations({ transaction: 'all' });
    hot.onModuleInit();
    await until(() => hot.status().stream.connected && hot.status().available && !hot.status().stream.recovery);
    scan.mockClear();
    const start = Date.now();
    for (let i = 0; i < 220; i++) emit('test-' + i);
    await until(
      () =>
        writer.getStatus().writtenEvents >= 220 &&
        !!hot.status().stream.lastAckAt &&
        hot.status().stream.pendingRecords === 0,
    );
    expect((await ds.query('SELECT COUNT(*) AS n FROM log_events'))[0].n).toBe(220);
    console.info('220 log burst confirmed ms', Date.now() - start);
    await wait(1100);
    expect(scan.mock.calls.every(call => !!call[2])).toBe(true);
    // Fail the checkpoint insert after event insertion. Neither may survive rollback.
    await ds.query(
      "CREATE TRIGGER reject_cp BEFORE INSERT ON log_ingestion_checkpoints BEGIN SELECT RAISE(ABORT,'offline'); END",
    );
    emit('during-outage');
    await until(() => hot.status().stream.reconnects > 0);
    expect((await ds.query('SELECT COUNT(*) AS n FROM log_events'))[0].n).toBe(220);
    await ds.query('DROP TRIGGER reject_cp');
    await until(() => hot.status().stream.connected && !hot.status().stream.recovery);
    await until(() => hot.status().pendingFiles === 0);
    expect((await ds.query('SELECT COUNT(*) AS n FROM log_events'))[0].n).toBe(221);
    hot.onModuleDestroy();
    emit('test-0');
    emit('teardown');
    await hot.beforeApplicationShutdown();
    expect((await ds.query('SELECT COUNT(*) AS n FROM log_events'))[0].n).toBe(222);
    expect((await ds.query('SELECT complete FROM log_ingestion_checkpoints'))[0].complete).toBe(1);
  } finally {
    await hot.beforeApplicationShutdown();
    if (ds.isInitialized) await ds.destroy();
    mutable.directory = original;
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);

it('rejects non-segment paths before invoking the database reader', async () => {
  const ingest = jest.fn(async () => 0);
  const stream = new LogStream(ingest, jest.fn());
  try {
    stream.start();
    await until(() => stream.connected);
    stream.append('../outside.ndjson', 1, 1, 'error');
    await until(() => stream.status().reconnects === 1);
    expect(ingest).not.toHaveBeenCalled();
    expect(stream.status().lastAckAt).toBeNull();
  } finally {
    stream.close();
  }
});
