import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FilesystemBrowserPackageStore } from '../package-store/browser-package-store';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';
import { BrowserManagedRuntimePlatform } from './browser-managed-runtime-platform';
import type { ManagedCdpTrustReader } from './browser-managed-cdp-whatsapp-handoff';
import { runBrowserPluginStagingCheck } from '../staging/browser-plugin-staging-cli';

const ref: InstalledBrowserReference = { origin: 'installed-package', providerId: 'test-browser',
  version: '1.0.0', artifactSha256: 'a'.repeat(64) };
async function fixture(run: (runtime: BrowserManagedRuntimePlatform, root: string) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-phase5-'));
  try { await run(new BrowserManagedRuntimePlatform(new FilesystemBrowserPackageStore({ root: path.join(root, 'packages') })), root); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('Shared installed-browser runtime composition', () => {
  it('uses the store root, immutable package pin and no vendor capability claims', async () => fixture(async (runtime, root) => {
    assert.equal(runtime.root, path.join(root, 'packages'));
    assert.equal(runtime.artifacts.paths.root, runtime.root);
    const input = { ...ref };
    const descriptor = runtime.descriptor(input);
    input.version = '2.0.0';
    assert.equal(descriptor.reference.version, '1.0.0');
    assert.ok(Object.isFrozen(descriptor.reference));
    assert.deepEqual(descriptor.declaredCapabilities, []);
    assert.throws(() => runtime.profiles('relative-profile-root'), /BROWSER_PROFILE_ROOT_NOT_ABSOLUTE/);
  }));
  it('shares profile ownership across separately constructed clients and pins provider/major/session', async () => fixture(async (runtime, root) => {
    const first = runtime.profiles(path.join(root, 'profiles'));
    const second = runtime.profiles(path.join(root, 'profiles'));
    const a = await first.leases.acquire('session-a', ref);
    const b = await second.leases.acquire('session-b', ref);
    assert.notEqual(a.profileIdentity, b.profileIdentity);
    await assert.rejects(second.leases.acquire('session-a', { ...ref, version: '1.1.0' }), /V2_PROFILE_LEASE_BUSY_OR_RECOVERY_REQUIRED/);
    assert.notEqual(first.volumes.allocate('session-a', { ...ref, version: '2.0.0' }).storagePath, a.profileIdentity);
    assert.notEqual(first.volumes.allocate('session-a', { ...ref, providerId: 'other-browser' }).storagePath, a.profileIdentity);
    await a.releaseIfNoLaunch();
    await b.releaseIfNoLaunch();
  }));
  it('rejects production V3 even with no feature warnings and a durable profile root', async () => fixture(async (runtime, root) => {
    if (process.platform !== 'linux') return;
    const previous = { ...process.env };
    try {
      process.env.BROWSER_V2_ACTIVATION_ENABLED = 'true';
      process.env.BROWSER_PACKAGE_CLUSTER_MODE = 'false';
      process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT = path.join(root, 'profiles');
      // Stub only the signed-contract read; no synthetic report grants native admission.
      runtime.artifacts.getLaunchContract = async () => ({ kind: 'standard-adapter-v1', proxyMode: 'none' });
      const readiness = { view: async () => { throw new Error('unexpected'); } } as ManagedCdpTrustReader;
      await assert.rejects(runtime.productionBinding(ref, readiness, []), /V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED/);
      process.env.BROWSER_V2_ACTIVATION_ENABLED = 'false';
      await assert.rejects(runtime.productionBinding(ref, readiness, []), /V2_RUNTIME_ACTIVATION_DISABLED/);
    } finally {
      for (const k of ['BROWSER_V2_ACTIVATION_ENABLED','BROWSER_PACKAGE_CLUSTER_MODE','BROWSER_PLUGIN_DURABLE_PROFILE_ROOT']) {
        if (previous[k] === undefined) delete process.env[k]; else process.env[k] = previous[k];
      }
    }
  }));
  it('rejects production and cluster-mode staging before any package access', async () => {
    const config = { BROWSER_V3_STAGING_ONLY: 'true', BROWSER_V2_ACTIVATION_ENABLED: 'false' };
    await assert.rejects(runBrowserPluginStagingCheck(ref.providerId, ref.version, { ...config, NODE_ENV: 'production' }), /STAGING_PRIVATE_LINUX_HOST_REQUIRED/);
    await assert.rejects(runBrowserPluginStagingCheck(ref.providerId, ref.version, { ...config, BROWSER_PACKAGE_CLUSTER_MODE: 'true' }), /STAGING_PRIVATE_LINUX_HOST_REQUIRED/);
  });
});
