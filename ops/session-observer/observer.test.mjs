// Explicit isolated Docker smoke test. No application startup, network or session data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

test('observer records only a terminated execution', { skip: !process.env.OBSERVER_TEST_IMAGE }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'openwa-observer-'));
  const incarnation = randomUUID();
  const script =
    "require('fs').writeFileSync('/tmp/openwa-incarnation-" + incarnation + "','fixture');setTimeout(()=>{},8000)";
  const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 30000 }).trim();
  let id;
  try {
    id = docker(
      'run',
      '--pull=never',
      '--network=none',
      '--read-only',
      '--tmpfs',
      '/tmp',
      '--entrypoint',
      'node',
      '-d',
      '--mount',
      'type=bind,source=' + dir + ',target=/run/openwa-exits,readonly',
      process.env.OBSERVER_TEST_IMAGE,
      '-e',
      script,
    );
    assert.match(id, /^[0-9a-f]{64}$/);
    execFileSync(process.execPath, [fileURLToPath(new URL('./observer.mjs', import.meta.url)), id, dir], {
      timeout: 30000,
    });
    const evidence = JSON.parse(readFileSync(join(dir, incarnation + '.json'), 'utf8'));
    assert.equal(evidence.container, id);
    assert.equal(evidence.incarnation, incarnation);
    assert.ok(evidence.finished > evidence.started && evidence.observed >= evidence.finished);
  } finally {
    if (/^[0-9a-f]{64}$/.test(id)) docker('rm', '-f', id);
    rmSync(dir, { recursive: true, force: true });
  }
});
