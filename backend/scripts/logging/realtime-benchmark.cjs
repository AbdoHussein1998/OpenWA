// Isolated writer-to-query visibility smoke benchmark. Run after npm run build.
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const { DataSource } = require('typeorm');
const dir = mkdtempSync(join(tmpdir(), 'openwa-benchmark-'));
process.env.LOG_ARCHIVE_DIR = dir;
const { applicationLogWriter: writer } = require('../../dist/common/services/logging/log-writer');
const { LogHotStorageService } = require('../../dist/common/services/logging/log-hot-storage.service');
const { LOG_DATA_ENTITIES } = require('../../dist/modules/logging/entities');
async function run() {
  const db = new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    entities: LOG_DATA_ENTITIES,
    synchronize: true,
  });
  const hot = new LogHotStorageService(db);
  const samples = { info: [], error: [] };
  try {
    await db.initialize();
    hot.onModuleInit();
    for (let i = 0; i < 500 && (!hot.status().available || hot.status().stream.recovery); i++) await wait(10);
    const started = process.cpuUsage();
    for (let i = 0; i < 40; i++) {
      const level = i % 2 ? 'error' : 'info';
      const eventId = 'bench-' + i;
      const start = performance.now();
      writer.write({
        eventId,
        sequenceNumber: i + 1,
        level,
        context: 'Synthetic',
        source: 'application',
        timestamp: new Date().toISOString(),
        message: 'benchmark',
        bootId: writer.bootId,
        instanceId: writer.instanceId,
      });
      while (!(await db.query('SELECT 1 FROM log_events WHERE "eventId" = ?', [eventId])).length) {
        if (performance.now() - start > 5000) throw Error('delivery timeout');
        await wait(2);
      }
      samples[level].push(performance.now() - start);
    }
    const p95 = values => Math.ceil(values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]);
    console.log(
      JSON.stringify({
        mode: hot.status().stream.mode,
        samplesPerLevel: 20,
        infoP95Ms: p95(samples.info),
        errorP95Ms: p95(samples.error),
        cpuUs: process.cpuUsage(started),
        rss: process.memoryUsage().rss,
        dropped: writer.getStatus().dropped,
      }),
    );
  } finally {
    await hot.beforeApplicationShutdown();
    if (db.isInitialized) await db.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
}
run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
