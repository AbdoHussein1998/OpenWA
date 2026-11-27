import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const scratch = mkdtempSync(join(tmpdir(), 'openwa-compose-check-'));
const defaults = [
  'DATABASE_SYNCHRONIZE', 'MAIN_DATABASE_SYNCHRONIZE',
  'PROXY_REGISTRY_ENABLED', 'PROXY_RUNTIME_ATTEMPTS_ENABLED', 'PROXY_NETWORK_EVIDENCE_ENABLED',
  'PROXY_ALLOCATION_ENABLED', 'PROXY_MUTATIONS_ENABLED',
];
const shellEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  /^(?:path|pathext|systemroot|windir|home|userprofile|appdata|localappdata|temp|tmp|comspec|programdata|programfiles(?:\(x86\))?|programw6432)$/i.test(name)));

class ComposeRenderError extends Error {}

/** Render with synthetic config and emit only policy results, never the rendered environment. */
function render(file, evidence) {
  const files = ['-f', join(root, file)];
  if (evidence) files.push('-f', join(here, 'compose.evidence.yml'));
  const result = spawnSync('docker', ['compose', '--env-file', join(scratch, 'env'), ...files,
    'config', '--format', 'json'], {
    cwd: root, env: evidence ? { ...shellEnv, PROXY_NETWORK_EVIDENCE_HOST_FILE: evidence } : shellEnv,
    encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
  });
  if (result.status !== 0) {
    throw new ComposeRenderError(`Compose could not render ${file} (exit ${result.status ?? 'unavailable'})`);
  }
  return JSON.parse(result.stdout).services['al-hakim-api'];
}

function checkApi(api) {
  assert.ok(api, 'Backend service is missing');
  for (const key of defaults) assert.equal(String(api.environment?.[key]), 'false', `${key} defaults to disabled`);
  assert.notEqual(String(api.environment?.DATABASE_LOGGING), 'true', 'SQL query logging defaults to disabled');
  assert.notEqual(String(api.environment?.NODE_TLS_REJECT_UNAUTHORIZED), '0', 'TLS validation defaults to enabled');
  assert.equal(api.deploy?.replicas ?? 1, 1, 'Deployment expects one backend replica');
  assert.ok(api.container_name, 'A fixed backend service identity prevents accidental Compose scaling');
  assert.equal(api.privileged ?? false, false, 'Backend must not be privileged');
  assert.equal(api.read_only, true, 'Root filesystem is read-only');
  assert.equal(api.stop_grace_period, '45s', 'Backend stop grace period');
  assert.ok(api.cap_drop?.includes('ALL'), 'Backend starts from a restricted capabilities set');
  assert.equal(api.volumes?.filter(volume => volume.target === '/app/data').length, 1, 'One persistent application data mount');
}

try {
  writeFileSync(join(scratch, 'env'), '');
  const evidence = join(scratch, 'fixture-evidence.json');
  writeFileSync(evidence, '{}');
  for (const file of ['docker-compose.yml', 'docker-compose.dev.yml']) {
    const baseline = render(file);
    checkApi(baseline);
    const staging = render(file, evidence);
    checkApi(staging);
    const target = '/run/openwa/network-evidence.json';
    const mount = staging.volumes.find(volume => volume.target === target);
    assert.equal(staging.environment.PROXY_NETWORK_EVIDENCE_FILE, target, 'Container evidence path');
    assert.equal(mount?.read_only, true, 'Evidence mount is read-only');
    assert.equal(mount?.bind?.create_host_path, false, 'Evidence source must already exist');
    console.log(`PASS ${file} defaults and staging mount`);
  }
} catch (error) {
  console.error(`FAIL ${error instanceof assert.AssertionError || error instanceof ComposeRenderError ? error.message : 'Compose output could not be validated'}`);
  process.exitCode = 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
