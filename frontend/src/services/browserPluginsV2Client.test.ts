import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserPluginsV2Client, type BrowserPluginRequester } from './browserPluginsV2Client.ts';

interface SeenRequest { path: string; options: RequestInit }
function harness() {
  const seen: SeenRequest[] = [];
  const client = createBrowserPluginsV2Client((async <T>(path: string, options: RequestInit = {}) => {
    seen.push({ path, options });
    return {} as T;
  }) as BrowserPluginRequester);
  return { client, seen };
}

test('Browser plugin management operations use only their exact admin endpoints', async () => {
  const { client, seen } = harness();
  await client.capabilities();
  await client.list();
  await client.job('job-id');
  await client.cancel('job-id');
  await client.preflight('obscura', '1.0.0');
  await client.prepare('obscura', '1.0.0');
  await client.compatibility('obscura', '1.0.0');
  await client.activationPreview('obscura', '1.0.0');
  assert.deepEqual(seen.map(s => `${s.options.method ?? 'GET'} ${s.path}`), [
    'GET /infra/browsers/plugins/capabilities',
    'GET /infra/browsers/plugins',
    'GET /infra/browsers/plugins/jobs/job-id',
    'POST /infra/browsers/plugins/jobs/job-id/cancel',
    'GET /infra/browsers/plugins/obscura/versions/1.0.0/preflight',
    'POST /infra/browsers/plugins/obscura/versions/1.0.0/prepare',
    'GET /infra/browsers/plugins/obscura/versions/1.0.0/compatibility',
    'GET /infra/browsers/plugins/obscura/versions/1.0.0/activation-preview',
  ]);
  assert.equal(seen.some(s => s.path.includes('/drivers/install') || s.path.includes('/switch/activate')), false);
});

test('upload uses multipart field "file" with an idempotency key', async () => {
  const { client, seen } = harness();
  const signedZip = new File([new Uint8Array([0x50, 0x4b])], 'example.zip', { type: 'application/zip' });
  await client.installUpload(signedZip, 'retry-token-123');
  const req = seen[0];
  assert.equal(req.path, '/infra/browsers/plugins/install');
  assert.equal(req.options.method, 'POST');
  assert.ok(req.options.body instanceof FormData);
  assert.equal((req.options.body as FormData).get('file') instanceof File, true);
  assert.deepEqual(req.options.headers, { 'Idempotency-Key': 'retry-token-123' });
});

test('catalog submission accepts an approved ID, never a caller-supplied URL', async () => {
  const { client, seen } = harness();
  await client.installCatalog('approved-obscura', 'retry-token-123');
  assert.equal(seen[0].path, '/infra/browsers/plugins/install/catalog');
  assert.equal(seen[0].options.method, 'POST');
  assert.deepEqual(JSON.parse(seen[0].options.body as string), { catalogId: 'approved-obscura' });
});

test('URL path components are encoded, not concatenated unsafely', async () => {
  const { client, seen } = harness();
  await client.preflight('foo/bar', '1.0.0?x=1');
  await client.job('job/x?y');
  assert.equal(seen[0].path, '/infra/browsers/plugins/foo%2Fbar/versions/1.0.0%3Fx%3D1/preflight');
  assert.equal(seen[1].path, '/infra/browsers/plugins/jobs/job%2Fx%3Fy');
});

test('I5f activation is exact-version and routes recovery separately from legacy browser switching', async () => {
  const { client, seen } = harness();
  await client.switchStatus();
  await client.activateVersion('obscura', '1.2.3', 'a'.repeat(64));
  await client.verifyActivation();
  await client.rollbackActivation();
  await client.verifyRollback();
  await client.clearSwitchJournal();
  assert.deepEqual(seen.map(s => `${s.options.method ?? 'GET'} ${s.path}`), [
    'GET /infra/browsers/plugins/switch/status',
    'POST /infra/browsers/plugins/switch/obscura/1.2.3/activate',
    'POST /infra/browsers/plugins/switch/verify',
    'POST /infra/browsers/plugins/switch/rollback',
    'POST /infra/browsers/plugins/switch/verify-rollback',
    'POST /infra/browsers/plugins/switch/clear-terminal',
  ]);
  assert.deepEqual(JSON.parse(seen[1].options.body as string), {
    artifactSha256: 'a'.repeat(64), singleNodeConfirmed: true,
    acknowledgeFeatureWarnings: true,
  });
  assert.equal(seen.some(s => s.path.includes('/browsers/switch/activate') ||
    s.path.includes('/drivers/install')), false);
});

test('V3 large archives go only to canonical streamed endpoint, and compatibility verification is admin-scoped', async () => {
  const { client, seen } = harness();
  const signedZip = new File([new Uint8Array([0x50, 0x4b])], 'large-v3.zip');
  await client.installUpload(signedZip, 'large-release-123');
  await client.verify('non-chromium-cdp', '2.3.4');
  assert.deepEqual(seen.map(s => `${s.options.method ?? 'GET'} ${s.path}`), [
    'POST /infra/browsers/plugins/install',
    'POST /infra/browsers/plugins/non-chromium-cdp/versions/2.3.4/verify',
  ]);
  assert.ok(seen[0].options.body instanceof FormData);
  assert.deepEqual(seen[0].options.headers, { 'Idempotency-Key': 'large-release-123' });
});


test('unified upload uses the same endpoint for both small and large-format named ZIPs', async () => {
  const { client, seen } = harness();
  for (const name of ['chromium.zip', 'non-chromium.zip', 'large-v3.zip'])
    await client.installUpload(new File(['zip'], name));
  assert.deepEqual(seen.map(s => s.path), Array(3).fill('/infra/browsers/plugins/install'));
});
test('publisher approval and revocation are separate explicit admin requests', async () => {
  const { client, seen } = harness();
  const registry = { example: { keys: [{ id: 'key', spki: 'public-only', status: 'active' }] } };
  await client.publishers(); await client.enrollPublisher(registry); await client.revokePublisher('example');
  assert.deepEqual(seen.map(s => s.path), ['/infra/browsers/plugins/publishers', '/infra/browsers/plugins/publishers', '/infra/browsers/plugins/publishers/example/revoke']);
  assert.deepEqual(JSON.parse(seen[1].options.body as string), { registry, confirmed: true });
  assert.deepEqual(JSON.parse(seen[2].options.body as string), { confirmed: true });
});

test('persistent installation settings and individual key rotation use explicit admin endpoints', async () => {
  const { client, seen } = harness();
  const key = { id: 'new/key', spki: 'public-only', status: 'active' as const };
  await client.installationSettings();
  await client.updateInstallationSettings(false);
  await client.addPublisherKey('example', key);
  await client.updatePublisherKey('example', 'old/key', 'revoked');
  assert.deepEqual(seen.map(s => `${s.options.method ?? 'GET'} ${s.path}`), [
    'GET /infra/browsers/plugins/settings', 'POST /infra/browsers/plugins/settings',
    'POST /infra/browsers/plugins/publishers/example/keys',
    'POST /infra/browsers/plugins/publishers/example/keys/old%2Fkey/status',
  ]);
  assert.deepEqual(JSON.parse(seen[1].options.body as string), { installationRequested: false, confirmed: true });
  assert.deepEqual(JSON.parse(seen[2].options.body as string), { key, confirmed: true });
  assert.deepEqual(JSON.parse(seen[3].options.body as string), { status: 'revoked', confirmed: true });
});
