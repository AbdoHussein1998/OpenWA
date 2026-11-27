import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import type { BrowserPackageV2Manifest } from '../package-install/browser-package-v2.schema';
import { parseBrowserPackageV2Manifest } from '../package-install/browser-package-v2.schema';
import type { BrowserPackageV3Manifest } from '../package-install/browser-package-v3.schema';
import { BrowserPackageInstallJobs } from '../package-install/browser-install-job.coordinator';
import { FilesystemBrowserPackageStore } from '../package-store/browser-package-store';
import { BrowserPackagePaths } from '../package-store/browser-package-paths';
import { BrowserInstalledArtifactService, BrowserDependencyReceiptRepository } from './browser-installed-artifact.service';
import { assessNativeHost, inspectNativeExecutableHeader, mountExecutionStatus, currentBrowserHost } from './browser-native-preflight';
import { BrowserRuntimeWorkspace } from './browser-runtime-workspace';
import { BrowserPackageStorageMaintenance } from './browser-storage-maintenance';
import { createRestrictedOciPolicy } from './browser-oci-isolation-policy';
import { BrowserPackageLifecycle } from '../package-store/browser-package-lifecycle';
import { BrowserSwitchGate } from '../browser-switch-gate';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';

function hash(b: Buffer): string { return createHash('sha256').update(b).digest('hex'); }
function zip(files: readonly { name: string; data: Buffer; compress?: boolean; unixMode?: number }[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const { name, data, compress = false, unixMode = 0o100644 } of files) {
    const filename = Buffer.from(name);
    const bytes = compress ? deflateRawSync(data) : data;
    const method = compress ? 8 : 0;
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x800, 6);
    h.writeUInt16LE(method, 8); h.writeUInt32LE(bytes.length, 18);
    h.writeUInt32LE(data.length, 22); h.writeUInt16LE(filename.length, 26);
    local.push(h, filename, bytes);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE((3 << 8) | 20, 4);
    c.writeUInt16LE(20, 6); c.writeUInt16LE(0x800, 8); c.writeUInt16LE(method, 10);
    c.writeUInt32LE(bytes.length, 20); c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(filename.length, 28); c.writeUInt32LE((unixMode << 16) >>> 0, 38);
    c.writeUInt32LE(offset, 42);
    central.push(c, filename);
    offset += h.length + filename.length + bytes.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cd, end]);
}
function fixture(options: {
  bin?: Buffer;
  version?: string;
  hostRequirements?: BrowserPackageV2Manifest['hostRequirements'];
  runtimeKind?: BrowserPackageV2Manifest['runtimeKind'];
  ociImage?: string;
  capabilities?: string[];
} = {}) {
  const bin = options.bin ?? (process.platform === 'linux' ? fs.readFileSync('/bin/true') : Buffer.from('fake'));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const manifest: BrowserPackageV2Manifest = {
    schemaVersion: 2, providerId: 'obscura', version: options.version ?? '1.0.0',
    publisherId: 'acme', displayName: 'Test runtime', pluginApiVersionRange: '1',
    runtimeKind: options.runtimeKind ?? 'managed-cdp', profileKind: 'isolated-volume',
    platforms: [{ os: process.platform as 'linux', arch: process.arch as 'x64' }],
    files: [{ path: 'payload/browser', sha256: hash(bin), size: bin.length }],
    entrypoint: 'payload/browser', declaredCapabilities: options.capabilities ?? [],
    ...(options.hostRequirements ? { hostRequirements: options.hostRequirements } : {}),
    ...(options.ociImage ? { ociImage: options.ociImage } : {}),
  };
  const bytes = Buffer.from(JSON.stringify(manifest));
  const signed = sign(null, bytes, privateKey);
  const archive = zip([{ name: 'manifest.json', data: bytes },
    { name: 'manifest.sig', data: signed }, { name: 'payload/browser', data: bin }]);
  return { manifest, archive, manifestBytes: bytes, signature: signed, pub: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), bin };
}
async function install(f: ReturnType<typeof fixture>, root: string) {
  const store = new FilesystemBrowserPackageStore({ root });
  // Test-only baseline for an already-installed V2 package. New V2 admission is disabled.
  // Simulate bytes already installed by a historical release; verify with the
  // real installed-artifact service in each test, never with a legacy installer.
  parseBrowserPackageV2Manifest(f.manifest);
  const reference = (await store.reserveInstall({ providerId: f.manifest.providerId, version: f.manifest.version,
    artifactSha256: hash(f.archive), runtimeKind: f.manifest.runtimeKind, profileKind: f.manifest.profileKind })).reference;
  await store.advanceInstall(reference, 'validated');
  const final = new BrowserPackagePaths(root).artifact(reference.providerId, reference.version);
  fs.mkdirSync(final, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(final, 'payload'), { mode: 0o700 });
  fs.writeFileSync(path.join(final, 'manifest.json'), f.manifestBytes, { mode: 0o600 });
  fs.writeFileSync(path.join(final, 'manifest.sig'), f.signature, { mode: 0o600 });
  fs.writeFileSync(path.join(final, 'payload', 'browser'), f.bin, { mode: 0o600 });
  await store.advanceInstall(reference, 'staged');
  await store.commitInstalled(reference, { verifiedArtifactSha256: reference.artifactSha256, installDirectory: final });
  return { store, reference };
}
async function inTemp(fn: (root: string) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-i2-'));
  try { await fn(root); } finally { fs.rmSync(root, { force: true, recursive: true }); }
}
const EXPECTED_OCI = `registry.example.org/test/browser@sha256:${'a'.repeat(64)}`;

describe('I2 verified dependency preparation', () => {
  it('allows installing feature-limited browsers, then prepares a signed, native executable without activation', async () => {
    if (process.platform !== 'linux') return; // Windows/macOS runtime gates require platform runners.
    await inTemp(async root => {
      const f = fixture({ capabilities: [] }); // No IndexedDB/service-worker claims.
      const { store, reference } = await install(f, root);
      const inspector = new BrowserInstalledArtifactService(store, { root, trustedPublishers: { acme: f.pub } });
      const initial = await inspector.inspect(reference);
      assert.equal(initial.runnableOnHost, false);
      assert.equal(initial.manifestSchemaVersion, 2);
      assert.ok(initial.findings.some(x => x.code === 'EXECUTABLE_PERMISSION_DENIED'));
      const prepared = await inspector.prepare(reference);
      assert.equal(prepared.runnableOnHost, true, JSON.stringify(prepared.findings));
      assert.ok(prepared.entrypointPath);
      const native = spawnSync(prepared.entrypointPath!, [], { cwd: root, env: { PATH: '/usr/bin:/bin' }, shell: false, timeout: 5000 });
      assert.equal(native.status, 0, native.error?.message);
      assert.equal((await store.get('obscura', '1.0.0'))?.state, 'installed');
      assert.equal(fs.statSync(prepared.entrypointPath!).mode & 0o777, 0o500);
      new BrowserDependencyReceiptRepository(new BrowserPackagePaths(root)).write(prepared);
      const repository = new BrowserDependencyReceiptRepository(new BrowserPackagePaths(root));
      const saved = repository.read(reference)!;
      assert.ok(saved);
      assert.equal(saved.entrypointPath, null);
      assert.equal(saved.manifestSchemaVersion, 2);
      // Existing receipt records remain readable without the additive field.
      const { manifestSchemaVersion: _format, ...legacyReceipt } = prepared;
      repository.write(legacyReceipt);
      assert.equal(repository.read(reference)?.manifestSchemaVersion, undefined);
      assert.equal(saved.runnableOnHost, true);
      assert.equal(saved.reference.artifactSha256, hash(f.archive));
    });
  });

  it('keeps a historical active release and its profile intact while installing a new V3 release', async () => {
    await inTemp(async root => {
      const legacy = fixture();
      const { store, reference } = await install(legacy, root);
      // Metadata-only simulation of a previously certified legacy selection.
      await store.markAvailable(reference, 'legacy-probe');
      await store.recordCompatibility(reference, { verifierVersion: 'legacy-verifier',
        reportSha256: 'a'.repeat(64), checkedAt: new Date().toISOString() });
      await store.recordActivation(reference, 'legacy-journal', null);
      const legacyProfile = path.join(root, 'profiles', '.openwa-provider-profiles', 'obscura', 'format-1', 'isolated-volumes', 'fixture');
      fs.mkdirSync(legacyProfile, { recursive: true });
      fs.writeFileSync(path.join(legacyProfile, 'sentinel'), 'preserve');
      const { pluginApiVersionRange: _range, ociImage: _oci, ...common } = legacy.manifest;
      const manifest: BrowserPackageV3Manifest = { ...common, schemaVersion: 3, version: '2.0.0', pluginApiMajor: 2,
        runtimeKind: 'managed-cdp', profileKind: 'isolated-volume', executableFiles: [common.entrypoint],
        managedCdp: { contract: 'openwa-managed-cdp-v1', launchMode: 'standard-adapter-v1',
          discovery: 'attested-loopback-json-version', proxyMode: 'none', profileMode: 'private-persistent-directory' } };
      const { privateKey, publicKey } = generateKeyPairSync('ed25519');
      const bytes = Buffer.from(JSON.stringify(manifest));
      const archive = zip([{ name: 'manifest.json', data: bytes }, { name: 'manifest.sig', data: sign(null, bytes, privateKey) }, { name: 'payload/browser', data: legacy.bin }]);
      const filename = path.join(root, 'replacement.zip'); fs.writeFileSync(filename, archive);
      const jobs = new BrowserPackageInstallJobs(store, { root, trustedPublishers: { acme: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') } });
      const historicalId = '11111111-1111-1111-1111-111111111111';
      const now = new Date().toISOString();
      jobs.repository.persist({ id: historicalId, package: { ...reference, runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' }, source: 'upload', state: 'complete', progressPercent: 100, revision: 5, createdAt: now, updatedAt: now }, true);
      const queued = await jobs.enqueueSignedFile(filename);
      let done = false;
      for (let i = 0; i < 200; i++) {
        const job = await jobs.getJob(queued.id);
        if (job && ['complete', 'ready', 'blocked', 'failed', 'recovery-required'].includes(job.state)) {
          assert.equal(job.state, 'blocked', job.failureCode); done = true; break;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(done);
      assert.deepEqual(await store.getActiveReference(), reference);
      assert.deepEqual(await jobs.getPinnedReference(historicalId), reference);
      assert.equal((await jobs.getJob(historicalId))?.state, 'complete');
      assert.equal((await store.get('obscura', '2.0.0'))?.state, 'installed');
      assert.equal(fs.readFileSync(path.join(legacyProfile, 'sentinel'), 'utf8'), 'preserve');
      await assert.rejects(store.disableVersion(reference), (e: any) => e.code === 'PACKAGE_IN_USE');
      await assert.rejects(store.requestRemoval(reference), (e: any) => e.code === 'PACKAGE_IN_USE');
      // Re-enable is a separate signed-artifact inspection, not reuse of old approval.
      if (process.platform === 'linux') {
        const replacement = (await store.get('obscura', '2.0.0'))!.reference;
        const verifier = new BrowserInstalledArtifactService(store, { root, trustedPublishers: {
          acme: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
        } });
        const lifecycle = new BrowserPackageLifecycle(store, jobs, new BrowserSwitchGate(), verifier);
        await lifecycle.execute(replacement, 'disable');
        await assert.rejects(verifier.inspect(replacement), (e: any) => e.code === 'ARTIFACT_NOT_INSTALLED');
        const verified = await verifier.inspectDisabledForEnable(replacement);
        if (verified.runnableOnHost) {
          const binary = verified.entrypointPath!;
          fs.chmodSync(binary, 0o700);
          fs.appendFileSync(binary, 'changed');
          await assert.rejects(lifecycle.execute(replacement, 'enable'), (e: any) => e.code === 'ARTIFACT_HASH_MISMATCH');
          assert.equal((await store.get('obscura', '2.0.0'))?.state, 'disabled');
          fs.writeFileSync(binary, legacy.bin);
          fs.chmodSync(binary, 0o500);
          const enabled = await lifecycle.execute(replacement, 'enable');
          assert.equal(enabled.record.state, 'installed');
          assert.equal(enabled.record.compatibility, undefined);
          assert.equal(enabled.record.availabilityProbeId, undefined);
          assert.deepEqual(await store.getActiveReference(), reference);
        } else {
          await assert.rejects(lifecycle.execute(replacement, 'enable'), (e: any) => e.code === 'INVALID_STATE');
        }
      }

    });
  });

  it('host ABI mismatches are execution blockers but never installation blockers', async () => {
    await inTemp(async root => {
      const f = fixture({ hostRequirements: { abi: 'msvc' } });
      const { store, reference } = await install(f, root);
      const inspector = new BrowserInstalledArtifactService(store, { root, trustedPublishers: { acme: f.pub } });
      const inspected = await inspector.prepare(reference);
      assert.equal(inspected.runnableOnHost, process.platform === 'win32');
      if (process.platform !== 'win32') assert.ok(inspected.findings.some(x => x.code === 'HOST_ABI_UNSUPPORTED'));
      assert.equal((await store.get('obscura', '1.0.0'))?.state, 'installed');
    });
  });

  it('rejects changed file bytes, undeclared files, symlink artifacts and changed publisher', async () => {
    await inTemp(async root => {
      const f = fixture();
      const { store, reference } = await install(f, root);
      const inspector = new BrowserInstalledArtifactService(store, { root, trustedPublishers: { acme: f.pub } });
      const binary = path.join(root, 'artifacts', 'obscura', '1.0.0', 'payload', 'browser');
      fs.appendFileSync(binary, Buffer.from('tampered'));
      await assert.rejects(inspector.inspect(reference), (e: any) => e.code === 'ARTIFACT_HASH_MISMATCH');
      fs.writeFileSync(binary, f.bin);
      fs.writeFileSync(path.join(root, 'artifacts', 'obscura', '1.0.0', 'unlisted'), 'bad');
      await assert.rejects(inspector.inspect(reference), (e: any) => e.code === 'ARTIFACT_UNEXPECTED_FILE');
      fs.unlinkSync(path.join(root, 'artifacts', 'obscura', '1.0.0', 'unlisted'));
      fs.unlinkSync(binary);
      fs.symlinkSync('/bin/true', binary);
      await assert.rejects(inspector.inspect(reference));
      fs.unlinkSync(binary);
      fs.writeFileSync(binary, f.bin);
      const revoked = new BrowserInstalledArtifactService(store, { root, trustedPublishers: {} });
      await assert.rejects(revoked.inspect(reference), (e: any) => e.code === 'PUBLISHER_UNTRUSTED');
    });
  });

  it('returns binary format and native-library failures without claiming WhatsApp compatibility', async () => {
    await inTemp(async root => {
      const f = fixture({ bin: Buffer.from('#!/bin/sh\necho hi\n'), hostRequirements: { nativeLibraries: ['libopenwa-nonexistent.so.8'] } });
      const { store, reference } = await install(f, root);
      const inspector = new BrowserInstalledArtifactService(store, { root, trustedPublishers: { acme: f.pub } });
      const result = await inspector.prepare(reference);
      assert.equal(result.runnableOnHost, false);
      assert.ok(result.findings.some(x => x.code === 'EXECUTABLE_ARCH_MISMATCH'));
      assert.ok(result.findings.some(x => x.code === 'NATIVE_LIBRARY_MISSING'));
      assert.equal(fs.statSync(path.join(root, 'artifacts', 'obscura', '1.0.0', 'payload', 'browser')).mode & 0o111, 0);
    });
  });

  it('strict signed requirements reject arbitrary scripts, unsafe library paths and non-digest OCI tags', () => {
    const f = fixture();
    assert.throws(() => parseBrowserPackageV2Manifest({ ...f.manifest, hostRequirements: { scripts: ['apt install evil'] } }));
    assert.throws(() => parseBrowserPackageV2Manifest({ ...f.manifest, hostRequirements: { nativeLibraries: ['../../etc/passwd'] } }));
    assert.throws(() => parseBrowserPackageV2Manifest({ ...f.manifest, ociImage: 'test/browser:latest' }));
    assert.throws(() => parseBrowserPackageV2Manifest({ ...f.manifest, hostRequirements: { minGlibc: '99.0' } }));
    const validated = parseBrowserPackageV2Manifest({ ...f.manifest, hostRequirements: { abi: 'gnu', minGlibc: '2.28' } });
    assert.equal(validated.hostRequirements?.minGlibc, '2.28');
  });

  it('requires independent session lease proof and verified shutdown for private runtime scratch', async () => {
    await inTemp(async root => {
      const runtime = new BrowserRuntimeWorkspace(root);
      const ref: InstalledBrowserReference = { providerId: 'obscura', version: '1.0.0', origin: 'installed-package', artifactSha256: 'a'.repeat(64) };
      await assert.rejects(runtime.provision(ref, 'session-1', async () => { throw new Error('not owned'); }));
      const a = await runtime.provision(ref, 'session-1', async () => undefined);
      const b = await runtime.provision(ref, 'session-2', async () => undefined);
      assert.notEqual(a.scratchPath, b.scratchPath);
      assert.ok(!a.scratchPath.includes('session-1'));
      await assert.rejects(a.releaseAfterVerifiedStop(async () => false));
      assert.ok(fs.existsSync(a.scratchPath));
      await a.releaseAfterVerifiedStop(async () => true);
      assert.ok(!fs.existsSync(a.scratchPath));
      await b.releaseAfterVerifiedStop(async () => true);
    });
  });

  it('rejects symlinks in scratch and does not follow them into other directories', async () => {
    if (process.platform === 'win32') return;
    await inTemp(async root => {
      const runtime = new BrowserRuntimeWorkspace(root);
      const ref: InstalledBrowserReference = { providerId: 'obscura', version: '1.0.0', origin: 'installed-package', artifactSha256: 'b'.repeat(64) };
      const a = await runtime.provision(ref, 'session-1', async () => undefined);
      fs.symlinkSync(os.tmpdir(), path.join(a.scratchPath, 'escape'));
      await assert.rejects(a.releaseAfterVerifiedStop(async () => true), (e: any) => e.code === 'RUNTIME_SCRATCH_UNSAFE');
      assert.ok(fs.existsSync(a.scratchPath));
      fs.unlinkSync(path.join(a.scratchPath, 'escape'));
      await a.releaseAfterVerifiedStop(async () => true);
    });
  });

  it('enforces artifact quotas and removes only explicitly failed, stale staging under a held lease', async () => {
    await inTemp(async root => {
      const store = new FilesystemBrowserPackageStore({ root });
      const util = new BrowserPackageStorageMaintenance(store, { root, rollbackPins: () => [] });
      const metadata = await store.reserveInstall({ providerId: 'obscura', version: '1.0.0', artifactSha256: 'a'.repeat(64),
        runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' });
      await store.markFailed(metadata.reference, 'SYNTHETIC_FAILURE');
      const stage = path.join(root, 'staging', 'obscura', '1.0.0');
      fs.mkdirSync(stage, { recursive: true });
      fs.writeFileSync(path.join(stage, 'data.bin'), 'test');
      fs.utimesSync(stage, new Date(Date.now() - 100000), new Date(Date.now() - 100000));
      assert.equal(util.estimateUsage().installedAndStagedBytes, 4);
      assert.throws(() => util.assertWithinQuota(100, 50), (e: any) => e.code === 'PACKAGE_QUOTA_EXCEEDED');
      assert.equal(await util.removeFailedStaging(metadata.reference, 0), true);
      assert.ok(!fs.existsSync(stage));
    });
  });

  it('refuses deleting rollback-pinned staging or a stage with an installation lease', async () => {
    await inTemp(async root => {
      const store = new FilesystemBrowserPackageStore({ root });
      const metadata = await store.reserveInstall({ providerId: 'obscura', version: '1.0.0', artifactSha256: 'b'.repeat(64),
        runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' });
      await store.markFailed(metadata.reference, 'SYNTHETIC_FAILURE');
      const stage = path.join(root, 'staging', 'obscura', '1.0.0');
      fs.mkdirSync(stage, { recursive: true });
      const pinned = new BrowserPackageStorageMaintenance(store, { root, rollbackPins: () => [metadata.reference] });
      await assert.rejects(pinned.removeFailedStaging(metadata.reference, 0), (e: any) => e.code === 'CLEANUP_PACKAGE_PROTECTED');
      assert.ok(fs.existsSync(stage));
    });
  });

  it('refuses stale-stage cleanup while a second installer holds its exclusive lease', async () => {
    await inTemp(async root => {
      const store = new FilesystemBrowserPackageStore({ root });
      const reference = (await store.reserveInstall({ providerId: 'obscura', version: '1.0.0',
        artifactSha256: 'c'.repeat(64), runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' })).reference;
      await store.markFailed(reference, 'INTERRUPTED_FIXTURE');
      const stage = path.join(root, 'staging', 'obscura', '1.0.0');
      fs.mkdirSync(stage, { recursive: true });
      const { LocalBrowserInstallationLeases } = require('../package-install/browser-installation-lease') as typeof import('../package-install/browser-installation-lease');
      const leases = new LocalBrowserInstallationLeases(new BrowserPackagePaths(root));
      const held = await leases.acquire('obscura/1.0.0', '11111111-1111-1111-1111-111111111111');
      const util = new BrowserPackageStorageMaintenance(store, { root, rollbackPins: () => [] });
      try { await assert.rejects(util.removeFailedStaging(reference, 0), (e: any) => e.code === 'INSTALLATION_LEASE_BUSY'); }
      finally { await held.release(); }
      assert.ok(fs.existsSync(stage));
      assert.equal(await util.removeFailedStaging(reference, 0), true);
    });
  });

  it('applies the signed installer disk quota before publishing another package', async () => {
    await inTemp(async root => {
      const prior = process.env.BROWSER_PLUGIN_TOTAL_DISK_QUOTA_BYTES;
      try {
        process.env.BROWSER_PLUGIN_TOTAL_DISK_QUOTA_BYTES = String(256 * 1024 * 1024);
        const existing = path.join(root, 'artifacts', 'some-other-browser', '1.0.0');
        fs.mkdirSync(existing, { recursive: true });
        const fd = fs.openSync(path.join(existing, 'filler.bin'), 'wx');
        try { fs.ftruncateSync(fd, 256 * 1024 * 1024 - 1); } finally { fs.closeSync(fd); }
        const f = fixture();
        const store = new FilesystemBrowserPackageStore({ root });
        const { pluginApiVersionRange: _unused, ociImage: _oci, ...common } = f.manifest;
        const manifest: BrowserPackageV3Manifest = { ...common, schemaVersion: 3, pluginApiMajor: 2,
          runtimeKind: 'managed-cdp', profileKind: 'isolated-volume', executableFiles: [common.entrypoint],
          managedCdp: { contract: 'openwa-managed-cdp-v1', launchMode: 'standard-adapter-v1',
            discovery: 'attested-loopback-json-version', proxyMode: 'none', profileMode: 'private-persistent-directory' } };
        const { privateKey, publicKey } = generateKeyPairSync('ed25519');
        const bytes = Buffer.from(JSON.stringify(manifest));
        const archive = zip([{ name: 'manifest.json', data: bytes }, { name: 'manifest.sig', data: sign(null, bytes, privateKey) }, { name: 'payload/browser', data: f.bin }]);
        const uploaded = path.join(root, 'v3.zip'); fs.writeFileSync(uploaded, archive);
        const v3Jobs = new BrowserPackageInstallJobs(store, { root, trustedPublishers: { acme: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') } });
        await assert.rejects(v3Jobs.enqueueSignedFile(uploaded), (e: any) => e.code === 'PACKAGE_QUOTA_EXCEEDED');
        assert.equal(v3Jobs.repository.list().length, 0);
        assert.ok(!fs.existsSync(path.join(root, 'artifacts', 'obscura', '1.0.0')));
      } finally {
        if (prior === undefined) delete process.env.BROWSER_PLUGIN_TOTAL_DISK_QUOTA_BYTES;
        else process.env.BROWSER_PLUGIN_TOTAL_DISK_QUOTA_BYTES = prior;
      }
    });
  });

  it('keeps OCI transport declarative and disabled; validates pinned restricted execution arguments', async () => {
    const restricted = createRestrictedOciPolicy(EXPECTED_OCI);
    assert.equal(restricted.runnableInI2, false);
    assert.ok(restricted.args.includes('--cap-drop=ALL'));
    assert.ok(restricted.args.includes('--network=none'));
    assert.ok(!restricted.args.includes('--privileged'));
    assert.throws(() => createRestrictedOciPolicy('registry.example.org/test/browser:latest'));
    assert.throws(() => createRestrictedOciPolicy(EXPECTED_OCI, { uid: 0 }));
    await inTemp(async root => {
      const f = fixture({ runtimeKind: 'container-cdp', ociImage: EXPECTED_OCI });
      const { store, reference } = await install(f, root);
      const inspector = new BrowserInstalledArtifactService(store, { root, trustedPublishers: { acme: f.pub } });
      const result = await inspector.inspect(reference);
      assert.equal(result.ociImage, EXPECTED_OCI);
      assert.equal(result.runnableOnHost, false);
      assert.ok(result.findings.some(x => x.code === 'CONTAINER_RUNTIME_NOT_CONFIGURED'));
    });
  });

  it('parses Windows PE and macOS Mach-O native headers without running a foreign binary', () => {
    const pe = Buffer.alloc(512);
    pe.write('MZ'); pe.writeUInt32LE(128, 0x3c); pe.write('PE\0\0', 128, 'ascii');
    pe.writeUInt16LE(0x8664, 132);
    assert.equal(inspectNativeExecutableHeader(pe, 'win32', 'x64'), true);
    assert.equal(inspectNativeExecutableHeader(pe, 'win32', 'arm64'), false);
    const macho = Buffer.alloc(64);
    macho.writeUInt32LE(0xfeedfacf, 0); macho.writeUInt32LE(0x0100000c, 4);
    assert.equal(inspectNativeExecutableHeader(macho, 'darwin', 'arm64'), true);
    assert.equal(inspectNativeExecutableHeader(macho, 'darwin', 'x64'), false);
  });

  it('evaluates Linux mount noexec and native headers without executing them', () => {
    assert.equal(mountExecutionStatus('/private/root/bin', '1 0 0:1 / / rw - ext4 /dev/x rw\n2 1 0:2 / /private rw,noexec - tmpfs tmpfs rw'), 'noexec');
    assert.equal(mountExecutionStatus('/other', '1 0 0:1 / / rw - ext4 /dev/x rw\n2 1 0:2 / /private rw,noexec - tmpfs tmpfs rw'), 'exec');
    if (process.platform === 'linux') {
      const file = fs.readFileSync('/bin/true');
      assert.equal(inspectNativeExecutableHeader(file.subarray(0, 512), process.platform, process.arch as 'x64'), true);
      const result = assessNativeHost(fixture().manifest, '/bin/true', file.subarray(0, 512),
        { mountInfo: '1 0 0:1 / / rw,noexec - overlay overlay rw' });
      assert.ok(result.findings.some(x => x.code === 'EXECUTABLE_NOEXEC_MOUNT'));
      assert.ok(currentBrowserHost().abi === 'gnu' || currentBrowserHost().abi === 'musl' || currentBrowserHost().abi === 'unknown');
    }
  });
});
