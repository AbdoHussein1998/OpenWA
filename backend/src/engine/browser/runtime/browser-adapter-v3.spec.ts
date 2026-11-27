import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import { BrowserRuntimeWorkspace } from '../dependencies/browser-runtime-workspace';
import { BrowserRuntimeFactory } from './browser-runtime-factory';
import { BrowserManagedCdpProbeHarness } from './browser-managed-cdp-probe-harness';
import { adapterV1Args, allocatePrivateCdpPort, discoverAttestedAdapterCdp } from './launch-contract/browser-adapter-v1';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';
import type { BrowserProviderDescriptor } from '../contracts/browser-provider-descriptor';

const ref: InstalledBrowserReference = { origin: 'installed-package', providerId: 'different-cdp-browser',
  version: '1.0.0', artifactSha256: 'e'.repeat(64) };
const descriptor: BrowserProviderDescriptor = { reference: ref, displayName: 'Independent CDP engine',
  runtimeKind: 'managed-cdp', profileKind: 'isolated-volume', supportedPlatforms: [], declaredCapabilities: [] };

describe('V3 generic adapter: host-assigned loopback endpoint', () => {
  it('compiles bounded immutable adapter argv', async () => {
    const port = await allocatePrivateCdpPort();
    assert.ok(port > 0);
    assert.deepEqual(adapterV1Args({ port, profileDir: '/trusted/profile', headless: true }), [
      '--openwa-adapter-version=1', '--cdp-bind=127.0.0.1', `--cdp-port=${port}`,
      '--profile-dir=/trusted/profile', '--headless=true',
    ]);
    assert.throws(() => adapterV1Args({ port: 0, profileDir: '/x', headless: true }));
  });

  it('denies a remote, wrong-port or unrecognized browser websocket URL', async () => {
    const server = http.createServer((_req, response) => {
      response.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://10.0.0.2:9333/devtools/browser/remote' }));
    });
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      await assert.rejects(discoverAttestedAdapterCdp(port), (error: any) =>
        error.code === 'CDP_DISCOVERY_RESPONSE_INVALID');
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it('refuses a resolved V3 adapter before provisioning a workspace or marking a launch', async () => {
    if (process.platform !== 'linux') return;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-v3-runtime-'));
    try {
      const factory = { resolveNativeCdpForProbe: async () => ({ reference: ref,
        executablePath: '/never-execute', profileKind: 'isolated-volume',
        receipt: { manifestSchemaVersion: 3 },
        launchContract: { kind: 'standard-adapter-v1', proxyMode: 'none' } }) } as unknown as BrowserRuntimeFactory;
      const harness = new BrowserManagedCdpProbeHarness(factory, new BrowserRuntimeWorkspace(root));
      let marked = false;
      const lease = { sessionId: 'fixture-session-1', ownerToken: 'test-lease',
        profileIdentity: '/fixture/profile', assertCurrent: async () => undefined,
        markLaunchStarting: async () => { marked = true; } };
      await assert.rejects(harness.assertNativeLaunchPermitted(descriptor, ref), /V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED/);
      await assert.rejects(harness.launchForIsolatedTest({ descriptor, reference: ref, lease }), /V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED/);
      assert.equal(marked, false);
      assert.deepEqual(fs.readdirSync(root), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('refuses contradictory or missing launch evidence even if a factory returns an executable', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-v3-uncertain-'));
    try {
      for (const [receipt, launchContract, expected] of [
        [{ manifestSchemaVersion: 3 }, { kind: 'legacy-chromium-v2' }, /V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED/],
        [{ manifestSchemaVersion: 2 }, { kind: 'standard-adapter-v1' }, /V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED/],
        [undefined, undefined, /RUNTIME_LAUNCH_CONTRACT_UNCERTAIN/],
        [{ manifestSchemaVersion: 2 }, undefined, /RUNTIME_LAUNCH_CONTRACT_UNCERTAIN/],
      ] as const) {
        const factory = { resolveNativeCdpForProbe: async () => ({ reference: ref,
          executablePath: '/never-execute', receipt, launchContract }) } as unknown as BrowserRuntimeFactory;
        const harness = new BrowserManagedCdpProbeHarness(factory, new BrowserRuntimeWorkspace(root));
        await assert.rejects(harness.assertNativeLaunchPermitted(descriptor, ref), expected);
      }
      assert.deepEqual(fs.readdirSync(root), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
