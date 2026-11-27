import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { FilesystemBrowserPackageStore } from '../package-store/browser-package-store';
import { BrowserInstalledArtifactService } from '../dependencies/browser-installed-artifact.service';
import { BrowserInstalledProfileLeaseManager } from './browser-installed-profile-lease';
import { BrowserIsolatedVolumeAllocator } from './browser-isolated-volume-allocator';
import { BrowserRuntimeFactory } from './browser-runtime-factory';
import type { BrowserProviderDescriptor } from '../contracts/browser-provider-descriptor';
import type { BrowserPackageV3Manifest } from '../package-install/browser-package-v3.schema';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
async function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-native-v3-attempt-'));
  try { await run(await setup(root)); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}
async function setup(root: string) {
  const bytes = fs.readFileSync('/bin/true'); // Never executed by these tests.
  const manifest: BrowserPackageV3Manifest = {
    schemaVersion: 3, pluginApiMajor: 2, providerId: 'test-native-browser', version: '1.0.0',
    displayName: 'Native attempt fixture', publisherId: 'acme', runtimeKind: 'managed-cdp',
    profileKind: 'isolated-volume', platforms: [{ os: 'linux', arch: process.arch as 'x64' | 'arm64' }],
    entrypoint: 'payload/browser', executableFiles: ['payload/browser'],
    files: [{ path: 'payload/browser', size: bytes.length, sha256: hash(bytes) }], declaredCapabilities: [],
    managedCdp: { contract: 'openwa-managed-cdp-v1', launchMode: 'standard-adapter-v1',
      discovery: 'attested-loopback-json-version', proxyMode: 'none', profileMode: 'private-persistent-directory' },
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const store = new FilesystemBrowserPackageStore({ root });
  const ref = (await store.reserveInstall({ providerId: manifest.providerId, version: manifest.version,
    artifactSha256: 'a'.repeat(64), runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' })).reference;
  await store.advanceInstall(ref, 'validated');
  const final = store.paths.artifact(ref.providerId, ref.version);
  fs.mkdirSync(path.join(final, 'payload'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(final, 'manifest.json'), manifestBytes, { mode: 0o600 });
  fs.writeFileSync(path.join(final, 'manifest.sig'), sign(null, manifestBytes, privateKey), { mode: 0o600 });
  const executablePath = path.join(final, 'payload', 'browser');
  fs.writeFileSync(executablePath, bytes, { mode: 0o500 });
  await store.advanceInstall(ref, 'staged');
  await store.commitInstalled(ref, { verifiedArtifactSha256: ref.artifactSha256,
    installDirectory: final, manifestSha256: hash(manifestBytes) });
  const artifacts = new BrowserInstalledArtifactService(store, { root, trustedPublishers: {
    acme: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  } });
  const leases = new BrowserInstalledProfileLeaseManager(new BrowserIsolatedVolumeAllocator(path.join(root, 'profiles')));
  const descriptor: BrowserProviderDescriptor = { reference: ref, displayName: 'Native fixture',
    runtimeKind: 'managed-cdp', profileKind: 'isolated-volume', supportedPlatforms: [], declaredCapabilities: [] };
  return { ref, descriptor, artifacts, store, leases, executablePath, manifestBytes, bytes,
    factory: new BrowserRuntimeFactory(artifacts, store) };
}

(process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch) ? describe : describe.skip)('V3 non-executing native attempt boundary', () => {
  it('binds signed manifest and entrypoint to a durable session attempt without granting execution', () => fixture(async f => {
    const result = await f.factory.reserveNativeV3Attempt(f.descriptor, f.ref, 'one', f.leases);
    assert.equal(result.executionAuthorized, false);
    assert.equal(result.executablePath, f.executablePath);
    assert.equal(result.attempt.manifestSha256, hash(f.manifestBytes));
    assert.equal(result.attempt.entrypointSha256, hash(f.bytes));
    assert.deepEqual(result.attempt.reference, f.ref);
    assert.equal(result.attempt.sessionId, 'one');
    assert.equal(result.attempt.ownerToken, result.lease.ownerToken);
    assert.equal(result.attempt.profileIdentity, result.lease.profilePath);
    const marker = JSON.parse(fs.readFileSync(path.join(result.lease.leasePath, 'launch.json'), 'utf8'));
    assert.equal(marker.attemptId, result.attempt.attemptId);
    assert.equal(marker.manifestSha256, result.attempt.manifestSha256);
    assert.equal(marker.entrypointSha256, result.attempt.entrypointSha256);
    assert.ok(!fs.existsSync(result.lease.profilePath));
    await result.attempt.assertCurrent();
    await assert.rejects(f.factory.resolveNativeCdpForProbe(f.descriptor, f.ref), /V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED/);
    await assert.rejects(result.lease.releaseIfNoLaunch(), /V2_PROFILE_LAUNCH_OUTCOME_UNVERIFIED/);
    // No subprocess was created in this test: absence is known by construction.
    await result.attempt.releaseAfterVerifiedStop(async () => undefined);
    await assert.rejects(result.attempt.assertCurrent());
  }));
  it('fences same-major profile reuse, but allows an independent session', () => fixture(async f => {
    const first = await f.factory.reserveNativeV3Attempt(f.descriptor, f.ref, 'one', f.leases);
    await assert.rejects(f.leases.acquire('one', { ...f.ref, version: '1.2.0' }), /V2_PROFILE_LEASE_BUSY/);
    const second = await f.factory.reserveNativeV3Attempt(f.descriptor, f.ref, 'two', f.leases);
    assert.notEqual(first.attempt.profileIdentity, second.attempt.profileIdentity);
    assert.notEqual(first.attempt.attemptId, second.attempt.attemptId);
    await first.attempt.releaseAfterVerifiedStop(async () => undefined);
    await second.attempt.releaseAfterVerifiedStop(async () => undefined);
  }));
  it('rejects artifact bytes changed after installation and releases an unstarted lease', () => fixture(async f => {
    fs.chmodSync(f.executablePath, 0o700);
    fs.writeFileSync(f.executablePath, Buffer.alloc(f.bytes.length, 42));
    await assert.rejects(f.factory.reserveNativeV3Attempt(f.descriptor, f.ref, 'one', f.leases), /ARTIFACT_HASH_MISMATCH/);
    const lease = await f.leases.acquire('one', f.ref);
    await lease.releaseIfNoLaunch();
  }));
  it('rejects a descriptor for a different digest before acquiring a lease', () => fixture(async f => {
    await assert.rejects(f.factory.reserveNativeV3Attempt({ ...f.descriptor, reference: {
      ...f.ref, artifactSha256: 'b'.repeat(64) } }, f.ref, 'one', f.leases), /RUNTIME_PROVIDER_PIN_MISMATCH/);
    const lease = await f.leases.acquire('one', f.ref);
    await lease.releaseIfNoLaunch();
  }));
  it('retains the fence when a digest changes during stop verification, even with the same attempt UUID', () => fixture(async f => {
    const result = await f.factory.reserveNativeV3Attempt(f.descriptor, f.ref, 'one', f.leases);
    const file = path.join(result.lease.leasePath, 'launch.json');
    await assert.rejects(result.attempt.releaseAfterVerifiedStop(async () => {
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({ ...record, entrypointSha256: 'b'.repeat(64) }));
    }), /V2_PROFILE_LAUNCH_MARKER_CHANGED/);
    await assert.rejects(result.attempt.assertCurrent(), /V2_PROFILE_LAUNCH_MARKER_CHANGED/);
    await assert.rejects(f.leases.acquire('one', f.ref), /V2_PROFILE_LEASE_BUSY/);
    assert.ok(fs.existsSync(file));
  }));
  it('rejects invalid marker bindings and snapshots valid inputs before awaiting', () => fixture(async f => {
    const lease = await f.leases.acquire('one', f.ref);
    const binding = { manifestSha256: hash(f.manifestBytes), entrypointSha256: hash(f.bytes), proxyMode: 'none' as const };
    await assert.rejects(lease.markNativeV3LaunchStarting({ ...binding, entrypointSha256: 'invalid' }), /V3_PROFILE_ATTEMPT_BINDING_INVALID/);
    const pending = lease.markNativeV3LaunchStarting(binding);
    binding.entrypointSha256 = 'b'.repeat(64);
    const attempt = await pending;
    assert.equal(attempt.entrypointSha256, hash(f.bytes));
    await attempt.assertCurrent();
    await attempt.releaseAfterVerifiedStop(async () => undefined);
  }));
});
