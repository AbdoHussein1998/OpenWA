import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('first deployment creates production defaults and subsequent deployments preserve operator settings', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'openwa-env-'));
  const file = join(cwd, '.env');
  const run = () => execFileSync(process.execPath, [fileURLToPath(new URL('./ensure-production-env.mjs', import.meta.url))], { cwd });
  try {
    run();
    const initial = readFileSync(file, 'utf8');
    assert.match(initial, /^NODE_ENV=production$/m);
    assert.match(initial, /^DATABASE_SYNCHRONIZE=false$/m);
    assert.match(initial, /^MAIN_DATABASE_SYNCHRONIZE=false$/m);
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0);
    writeFileSync(file, 'CUSTOM=preserve\n');
    run();
    assert.equal(readFileSync(file, 'utf8'), 'CUSTOM=preserve\n');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
