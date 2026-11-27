import * as assert from 'node:assert/strict';
import * as net from 'node:net';
import { BrowserRuntimeFactory } from './browser-runtime-factory';
import { BrowserLinuxProcessInspector } from './browser-linux-process-inspector';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';
import type { BrowserProviderDescriptor } from '../contracts/browser-provider-descriptor';

const reference: InstalledBrowserReference = { origin: 'installed-package', providerId: 'fixture', version: '1.0.0', artifactSha256: 'a'.repeat(64) };
const descriptor: BrowserProviderDescriptor = { reference, displayName: 'Fixture', runtimeKind: 'managed-cdp', profileKind: 'isolated-volume', supportedPlatforms: [], declaredCapabilities: [] };
function factory(schema: number | undefined, kind: string | undefined) {
  const receipt = { reference, manifestSchemaVersion: schema, runnableOnHost: true, entrypointPath: '/fixture', runtimeKind: 'managed-cdp', entrypointSha256: 'b'.repeat(64), manifestSha256: 'c'.repeat(64) };
  return new BrowserRuntimeFactory({ inspect: async () => receipt, ...(kind ? { getLaunchContract: async () => ({ kind, proxyMode: 'none' }) } : {}) } as any,
    { get: async () => ({ reference, state: 'installed', profileKind: 'isolated-volume', runtimeKind: 'managed-cdp' }) } as any);
}
async function withListener(host: string, port: number, run: (port: number) => Promise<void> | void) {
  const server = net.createServer();
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
    await run((server.address() as net.AddressInfo).port);
  } finally { if (server.listening) await new Promise<void>(resolve => server.close(() => resolve())); }
}
describe('Phase 7 native launch boundary', () => {
  it('blocks signed V3 even with a runnable artifact', async () => {
    await assert.rejects(factory(3, 'standard-adapter-v1').resolveNativeCdpForProbe(descriptor, reference), /V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED/);
  });
  it('blocks a V3 receipt with a missing or inconsistent launch contract', async () => {
    await assert.rejects(factory(3, undefined).resolveNativeCdpForProbe(descriptor, reference), /V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED/);
    await assert.rejects(factory(3, 'legacy-chromium-v2').resolveNativeCdpForProbe(descriptor, reference), /V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED/);
  });
  it('blocks a V3 launch contract even if the receipt omits the format', async () => {
    await assert.rejects(factory(undefined, 'standard-adapter-v1').resolveNativeCdpForProbe(descriptor, reference), /V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED/);
  });
  it('rejects missing or unknown format evidence instead of assuming V2', async () => {
    for (const [schema, kind] of [[undefined, undefined], [undefined, 'legacy-chromium-v2'], [2, undefined], [2, 'unknown']] as const) {
      await assert.rejects(factory(schema, kind).resolveNativeCdpForProbe(descriptor, reference), /RUNTIME_LAUNCH_CONTRACT_UNCERTAIN/);
    }
  });
  it('rejects a different receipt identity or a disabled record', async () => {
    const receipt = { reference, manifestSchemaVersion: 2, runnableOnHost: true, entrypointPath: '/fixture',
      runtimeKind: 'managed-cdp', entrypointSha256: 'b'.repeat(64), manifestSha256: 'c'.repeat(64) };
    const make = (ref: InstalledBrowserReference, state: string) => new BrowserRuntimeFactory(
      { inspect: async () => ({ ...receipt, reference: ref }), getLaunchContract: async () => ({ kind: 'legacy-chromium-v2' }) } as any,
      { get: async () => ({ reference, state, profileKind: 'isolated-volume', runtimeKind: 'managed-cdp' }) } as any);
    await assert.rejects(make({ ...reference, version: '9.0.0' }, 'installed').resolveNativeCdpForProbe(descriptor, reference), /PIN_MISMATCH/);
    await assert.rejects(make(reference, 'disabled').resolveNativeCdpForProbe(descriptor, reference), /PIN_MISMATCH/);
  });
  it('returns an immutable copy of the requested identity', async () => {
    const mutable = { ...reference };
    const result = await factory(2, 'legacy-chromium-v2').resolveNativeCdpForProbe(descriptor, mutable);
    mutable.version = '9.0.0';
    assert.equal(result.reference.version, '1.0.0');
    assert.ok(Object.isFrozen(result.reference));
  });
  it('preserves the historical V2 factory behavior', async () => {
    assert.equal((await factory(2, 'legacy-chromium-v2').resolveNativeCdpForProbe(descriptor, reference)).executablePath, '/fixture');
  });
});
describe('Phase 7 Linux listener checks', () => {
  it('attests a single owned IPv4 loopback listener', async () => {
    if (process.platform !== 'linux') return;
    const inspector = new BrowserLinuxProcessInspector();
    await withListener('127.0.0.1', 0, port => inspector.assertLoopbackListenerOwned(inspector.inspect(process.pid)!, port));
  });
  it('rejects wildcard listeners even when owned', async () => {
    if (process.platform !== 'linux') return;
    const inspector = new BrowserLinuxProcessInspector();
    await withListener('0.0.0.0', 0, port => assert.throws(() => inspector.assertLoopbackListenerOwned(inspector.inspect(process.pid)!, port), /CDP_LISTENER_ADDRESS_UNSAFE/));
  });
  it('rejects another listener on the same port', async () => {
    if (process.platform !== 'linux') return;
    const inspector = new BrowserLinuxProcessInspector();
    await withListener('127.0.0.1', 0, async port => {
      await withListener('127.0.0.2', port, () => assert.throws(() => inspector.assertLoopbackListenerOwned(inspector.inspect(process.pid)!, port), /CDP_LISTENER_ADDRESS_UNSAFE/));
    });
  });
  it('rejects an invalid port and stale root birth identity', async () => {
    if (process.platform !== 'linux') return;
    const inspector = new BrowserLinuxProcessInspector();
    const root = inspector.inspect(process.pid)!;
    assert.throws(() => inspector.assertLoopbackListenerOwned(root, 0), /CDP_PORT_INVALID/);
    assert.throws(() => inspector.assertLoopbackListenerOwned({ ...root, birthId: 'forged' }, 12345), /PROCESS_IDENTITY_CHANGED/);
  });
});
