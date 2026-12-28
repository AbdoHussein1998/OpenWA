// Run after the backend build. Only the child created here is terminated.
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const assert = require('node:assert/strict');

async function exercise() {
  const dir = mkdtempSync(join(tmpdir(), 'openwa-replay-'));
  process.env.LOG_ARCHIVE_DIR = dir;
  process.env.LOG_HOT_STORAGE_ENABLED = 'true';
  process.env.LOG_STREAM_ENABLED = 'true';
  const producer = spawn(
    process.execPath,
    [
      '-e',
      `
    const {applicationLogWriter:w}=require('./dist/common/services/logging/log-writer');
    w.write({eventId:'crash-replay',level:'error',timestamp:new Date().toISOString(),bootId:w.bootId,
      instanceId:w.instanceId,sequenceNumber:1,context:'Test',source:'application',message:'synthetic'});
    const timer=setInterval(()=>{if(w.getStatus().writtenEvents){clearInterval(timer);console.log('written');}},5);
    setInterval(()=>{},1000);
  `,
    ],
    { cwd: join(__dirname, '../..'), windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const exit = once(producer, 'exit');
  try {
    await once(producer.stdout, 'data', { signal: AbortSignal.timeout(10000) });
    assert.ok(producer.kill('SIGKILL'));
    await exit;
    const { DataSource } = require('typeorm');
    const { LOG_DATA_ENTITIES } = require('../../dist/modules/logging/entities');
    const { LogHotStorageService } = require('../../dist/common/services/logging/log-hot-storage.service');
    const db = new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: LOG_DATA_ENTITIES,
      synchronize: true,
    });
    await db.initialize();
    try {
      for (let boot = 0; boot < 2; boot++) {
        const hot = new LogHotStorageService(db);
        hot.onModuleInit();
        try {
          for (let i = 0; i < 500 && !hot.status().available; i++) await wait(10);
          const rows = await db.query('SELECT "eventId" FROM log_events');
          assert.deepEqual(rows, [{ eventId: 'crash-replay' }]);
        } finally {
          await hot.beforeApplicationShutdown();
        }
      }
      console.log('Forced writer exit: recovered one record across two starts without duplication.');
    } finally {
      await db.destroy();
    }
  } finally {
    if (producer.exitCode === null && !producer.signalCode) producer.kill('SIGKILL');
    await exit;
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
exercise().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
