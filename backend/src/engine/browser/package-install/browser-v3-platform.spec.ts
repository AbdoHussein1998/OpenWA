import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { parseBrowserPackageV3Manifest, type BrowserPackageV3Manifest } from './browser-package-v3.schema';
import { BrowserPackageInstallError } from './browser-package-v2.schema';
import { parseBrowserPackageManifest } from './browser-package-manifest';
import { BrowserPublisherTrustStore } from './browser-package-signature.service';
import { BrowserFileBundle } from './browser-file-bundle';
import { BrowserPackageInstallJobs } from './browser-install-job.coordinator';
import { FilesystemBrowserPackageStore } from '../package-store/browser-package-store';
import { BrowserManager } from '../browser.manager';
import { BrowserInstalledArtifactService } from '../dependencies/browser-installed-artifact.service';

const hash = (raw: Buffer) => createHash('sha256').update(raw).digest('hex');
function zip(files: Array<{ name: string; data: Buffer; compress?: boolean; unixMode?: number }>): Buffer {
  const local: Buffer[] = [], central: Buffer[] = [];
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
    c.writeUInt32LE(offset, 42); central.push(c, filename);
    offset += h.length + filename.length + bytes.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cd, end]);
}
const binary = Buffer.from('\x7fELF\x02\x01\x01\x00' + '\0'.repeat(80), 'binary');
binary.writeUInt16LE(process.arch === 'arm64' ? 183 : 62, 18);
const helper = Buffer.from(binary);
function fixture(proxyMode: BrowserPackageV3Manifest['managedCdp']['proxyMode'] = 'none', embedded = false, corrupt?: 'signature' | 'payload') {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const manifest: BrowserPackageV3Manifest = {
    schemaVersion: 3, pluginApiMajor: 2, providerId: 'example-browser', version: '1.0.0',
    publisherId: 'acme', displayName: 'Example Browser', runtimeKind: 'managed-cdp',
    profileKind: 'isolated-volume', platforms: [{ os: process.platform as 'linux', arch: process.arch as 'x64' }],
    entrypoint: 'payload/bin/adapter', executableFiles: ['payload/bin/adapter', 'payload/bin/worker'],
    files: [
      { path: 'payload/bin/adapter', size: binary.length, sha256: hash(binary) },
      { path: 'payload/bin/worker', size: helper.length, sha256: hash(helper) },
    ],
    managedCdp: { contract: 'openwa-managed-cdp-v1', launchMode: 'standard-adapter-v1',
      discovery: 'attested-loopback-json-version', proxyMode,
      profileMode: 'private-persistent-directory' },
    declaredCapabilities: ['cdp', 'persistent-storage'],
  };
  const json = Buffer.from(JSON.stringify(manifest));
  const sig = sign(null, json, privateKey);
  if (corrupt === 'signature') sig[0] ^= 1;
  const publisher = Buffer.from(JSON.stringify({ publisherId: manifest.publisherId, keyId: 'first-use', algorithm: 'ed25519',
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }));
  const bytes = zip([{ name: 'manifest.json', data: json, compress: true },
    { name: 'manifest.sig', data: sig },
    ...(embedded ? [{ name: 'publisher.json', data: publisher }] : []),
    { name: 'payload/bin/adapter', data: corrupt === 'payload' ? Buffer.alloc(binary.length) : binary },
    { name: 'payload/bin/worker', data: helper }]);
  return { manifest, bytes, pub: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
}
async function completed(jobs: BrowserPackageInstallJobs, id: string) {
  for (let i = 0; i < 200; i++) {
    const result = await jobs.getJob(id);
    if (result && ['complete', 'ready', 'blocked', 'failed', 'cancelled', 'recovery-required'].includes(result.state)) return result;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('test installation timed out');
}

describe('V3 plugin platform: no vendor-specific backend code', () => {
  it('accepts only the strict versioned managed-CDP adapter contract', () => {
    const { manifest } = fixture();
    assert.equal(parseBrowserPackageManifest(manifest).schemaVersion, 3);
    for (const unsafe of [
      { ...manifest, initScript: 'curl attacker' },
      { ...manifest, pluginApiMajor: 900 },
      { ...manifest, entrypoint: '../bin/something' },
      { ...manifest, executableFiles: ['payload/bin/adapter', 'payload/bin/adapter'] },
      { ...manifest, managedCdp: { ...manifest.managedCdp, endpoint: 'ws://attacker' } },
      { ...manifest, managedCdp: { ...manifest.managedCdp, launchMode: 'arbitrary-shell' } },
      { ...manifest, files: [...manifest.files, { ...manifest.files[0], path: 'payload/bin/ADAPTER' }] },
    ]) assert.throws(() => parseBrowserPackageV3Manifest(unsafe));
  });

  it('preserves an ambiguous durable-copy failure as recovery-required without launching an installer', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-v3-copy-recovery-'));
    try {
      const f = fixture(), uploaded = path.join(folder, 'upload.zip');
      fs.writeFileSync(uploaded, f.bytes, { mode: 0o600 });
      const root = path.join(folder, 'store');
      const store = new FilesystemBrowserPackageStore({ root });
      const jobs = new BrowserPackageInstallJobs(store, { root, trustedPublishers: { acme: f.pub } });
      jobs.repository.saveUploadFile = async () => { throw new BrowserPackageInstallError('JOB_UPLOAD_CLEANUP_FAILED'); };
      await assert.rejects(jobs.enqueueSignedFile(uploaded, 'copy-failure-001'),
        (error: any) => error.code === 'JOB_UPLOAD_CLEANUP_FAILED');
      const [job] = jobs.repository.list();
      assert.equal(job.state, 'recovery-required');
      assert.equal(job.failureCode, 'JOB_UPLOAD_CLEANUP_FAILED');
      assert.equal((await jobs.enqueueSignedFile(uploaded, 'copy-failure-001')).id, job.id);
      assert.equal(jobs.repository.list().length, 1);
      assert.equal(await store.get(f.manifest.providerId, f.manifest.version), null);
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  });

  it('installs a signed V3 ZIP using the disk-backed journal and verifies signed helpers', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-v3-platform-'));
    try {
      const f = fixture(), uploaded = path.join(folder, 'upload.zip');
      fs.writeFileSync(uploaded, f.bytes, { mode: 0o600 });
      const bundle = await BrowserFileBundle.open(uploaded);
      assert.deepEqual(await bundle.metadata('manifest.sig', 64),
        (await bundle.metadata('manifest.sig', 64)));
      await bundle.verifyManifestFiles(f.manifest);
      const root = path.join(folder, 'store');
      const store = new FilesystemBrowserPackageStore({ root });
      const registry = new BrowserManager(store);
      const jobs = new BrowserPackageInstallJobs(store, { root, trustedPublishers: { acme: f.pub }, registry });
      const stages: string[] = [];
      jobs.subscribe(event => stages.push(event.state));
      const queued = await jobs.enqueueSignedFile(uploaded, 'retry-id-123');
      const result = await completed(jobs, queued.id);
      assert.equal(result.state, 'blocked', result.failureCode);
      assert.equal(result.artifactPublished, true);
      assert.equal(result.readiness?.nativeProbe, 'not-run');
      assert.equal(result.readiness?.verifiedNetworkSupport, 'unknown');
      assert.ok(result.readiness?.blockers.includes('V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED'));
      assert.ok(result.readiness?.blockers.includes('V3_NATIVE_SUPERVISOR_NOT_INTEGRATED'));
      assert.ok(result.readiness?.blockers.includes('V3_PROTECTED_CDP_RELAY_NOT_IMPLEMENTED'));
      assert.equal(result.readiness?.registryGeneration, registry.snapshot().generation);
      assert.deepEqual(stages.filter((value, i) => i === 0 || stages[i - 1] !== value),
        ['acquiring-lease', 'fetching', 'verifying', 'staging', 'publishing', 'artifact-published', 'preparing', 'checking-compatibility', 'registry-published', 'blocked']);
      const record = await store.get(f.manifest.providerId, f.manifest.version);
      assert.equal(record?.reference.artifactSha256, hash(f.bytes));
      assert.equal(fs.readFileSync(path.join(root, 'artifacts', f.manifest.providerId,
        f.manifest.version, 'payload', 'bin', 'worker')).toString('hex'), helper.toString('hex'));
      assert.equal((await jobs.enqueueSignedFile(uploaded, 'retry-id-123')).id, queued.id);
      assert.equal(registry.snapshot().resolveReference(record!.reference).packageState, 'installed');
      assert.equal(await store.getActiveReference(), null);
      // Automatic host preparation checks native ABI before granting permissions.
      if (process.platform === 'linux') {
        const artifacts = new BrowserInstalledArtifactService(store,
          { root, trustedPublishers: { acme: f.pub } });
        const candidate = await artifacts.inspect(record!.reference);
        assert.equal(candidate.manifestSchemaVersion, 3);
        assert.equal(candidate.runnableOnHost, true);
        const prepared = await artifacts.prepare(record!.reference);
        assert.equal(prepared.runnableOnHost, true,
          JSON.stringify(prepared.findings.filter(item => item.severity === 'blocker')));
        assert.deepEqual(await artifacts.getLaunchContract(record!.reference),
          { kind: 'standard-adapter-v1', proxyMode: 'none' });
        const helperFile = path.join(root, 'artifacts', f.manifest.providerId,
          f.manifest.version, 'payload', 'bin', 'worker');
        assert.ok((fs.statSync(helperFile).mode & 0o111) !== 0);
        fs.chmodSync(helperFile, 0o700);
        fs.appendFileSync(helperFile, Buffer.from('changed'));
        await assert.rejects(artifacts.inspect(record!.reference),
          (error: any) => error.code === 'ARTIFACT_HASH_MISMATCH');
      }
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  });

  it('rejects a changed archive and a forged manifest file digest', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-v3-negative-'));
    try {
      const f = fixture(), uploaded = path.join(folder, 'bad.zip');
      const bad = Buffer.from(f.bytes);
      const pos = bad.indexOf(binary);
      assert.ok(pos >= 0);
      bad[pos + 12] ^= 1;
      fs.writeFileSync(uploaded, bad);
      const bundle = await BrowserFileBundle.open(uploaded);
      await assert.rejects(bundle.verifyManifestFiles(f.manifest), (e: any) => e.code === 'ARTIFACT_HASH_MISMATCH');
      const jobs = new BrowserPackageInstallJobs(new FilesystemBrowserPackageStore({ root: path.join(folder, 'store') }),
        { root: path.join(folder, 'store'), trustedPublishers: { acme: f.pub } });
      await assert.rejects(jobs.enqueueSignedFile(uploaded), (e: any) => e.code === 'ARTIFACT_HASH_MISMATCH');
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  });
});


describe('unified signed file intake V3', () => {
  it('detects the manifest schema and preserves verification', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unified-install-'));
    try {
      const f = fixture();
      const store = new FilesystemBrowserPackageStore({ root });
      const jobs = new BrowserPackageInstallJobs(store, { root, trustedPublishers: { acme: f.pub } });
      const file = path.join(root, 'test.zip');
      fs.writeFileSync(file, f.bytes);
      const job = await jobs.enqueueSignedFile(file, 'unified-token-123');
      assert.equal((await completed(jobs, job.id)).state, 'blocked');
      const untrusted = new BrowserPackageInstallJobs(store, { root, trustedPublishers: {} });
      await assert.rejects(() => untrusted.enqueueSignedFile(file), (e: any) => e.code === 'PUBLISHER_UNTRUSTED');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});


describe('unified publisher approval reaches both installation and preflight', () => {
  it('uses the live persisted trust store and rejects revoked releases', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unified-approval-'));
    try {
      const f = fixture(), store = new FilesystemBrowserPackageStore({ root });
      const jobs = new BrowserPackageInstallJobs(store, { root });
      const inspector = new BrowserInstalledArtifactService(store, { root });
      const trust = new BrowserPublisherTrustStore(root);
      const file = path.join(root, 'browser.zip'); fs.writeFileSync(file, f.bytes);
      await assert.rejects(jobs.enqueueSignedFile(file), (e: any) => e.code === 'PUBLISHER_UNTRUSTED');
      await trust.enroll({ acme: { keys: [{ id: 'test-key', spki: f.pub, status: 'active' }] } });
      const job = await jobs.enqueueSignedFile(file);
      assert.equal((await completed(jobs, job.id)).state, 'blocked');
      const record = await store.get(f.manifest.providerId, f.manifest.version);
      await inspector.inspect(record!.reference);
      await trust.revoke('acme');
      await assert.rejects(inspector.inspect(record!.reference), (e: any) => e.code === 'PUBLISHER_KEY_REVOKED');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});


describe('administrator upload first-use publisher enrollment', () => {
  it('pins a valid embedded key, installs, and verifies after restart without approval', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-first-use-'));
    try {
      const f = fixture('none', true), store = new FilesystemBrowserPackageStore({ root });
      const file = path.join(root, 'browser.zip'); fs.writeFileSync(file, f.bytes);
      const jobs = new BrowserPackageInstallJobs(store, { root });
      const job = await jobs.enqueueSignedFile(file);
      assert.equal((await completed(jobs, job.id)).state, 'blocked');
      const trust = new BrowserPublisherTrustStore(root);
      assert.equal(trust.list().find(p => p.publisherId === 'acme')?.keys[0].spki, f.pub);
      const record = await store.get(f.manifest.providerId, f.manifest.version);
      await new BrowserInstalledArtifactService(store, { root }).inspect(record!.reference);
      const substitute = fixture('none', true);
      fs.writeFileSync(file, substitute.bytes);
      await assert.rejects(jobs.enqueueSignedFile(file), (e: any) => e.code === 'SIGNATURE_INVALID');
      assert.equal(trust.list().find(p => p.publisherId === 'acme')?.keys[0].spki, f.pub);
      await trust.revoke('acme');
      fs.writeFileSync(file, f.bytes);
      await assert.rejects(jobs.enqueueSignedFile(file), (e: any) => e.code === 'PUBLISHER_KEY_REVOKED');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  for (const corrupt of ['signature', 'payload'] as const) {
    it(`does not enroll an embedded key with a corrupt ${corrupt}`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-invalid-'));
      try {
        const f = fixture('none', true, corrupt), store = new FilesystemBrowserPackageStore({ root });
        const file = path.join(root, 'browser.zip'); fs.writeFileSync(file, f.bytes);
        const jobs = new BrowserPackageInstallJobs(store, { root });
        await assert.rejects(jobs.enqueueSignedFile(file), (e: any) => e.code ===
          (corrupt === 'signature' ? 'SIGNATURE_INVALID' : 'ARTIFACT_HASH_MISMATCH'));
        assert.equal(new BrowserPublisherTrustStore(root).list().some(p => p.publisherId === 'acme'), false);
        assert.equal(jobs.repository.list().length, 0);
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });
  }
  it('preserves strict explicitly supplied registries', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-strict-'));
    try {
      const f = fixture('none', true), store = new FilesystemBrowserPackageStore({ root });
      const file = path.join(root, 'browser.zip'); fs.writeFileSync(file, f.bytes);
      const jobs = new BrowserPackageInstallJobs(store, { root, trustedPublishers: {} });
      await assert.rejects(jobs.enqueueSignedFile(file), (e: any) => e.code === 'PUBLISHER_UNTRUSTED');
      assert.equal(new BrowserPublisherTrustStore(root).list().some(p => p.publisherId === 'acme'), false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});


describe('Phase 6 durable readiness outcomes', () => {
  it('cancels after publication without deleting the committed artifact', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'install-cancel-published-'));
    try {
      const f = fixture(), store = new FilesystemBrowserPackageStore({ root });
      const jobs = new BrowserPackageInstallJobs(store, { root, trustedPublishers: { acme: f.pub }, registry: new BrowserManager(store) });
      const file = path.join(root, 'browser.zip'); fs.writeFileSync(file, f.bytes);
      let cancellation: Promise<unknown> | undefined;
      jobs.subscribe(event => { if (event.state === 'artifact-published') cancellation = jobs.requestCancellation(event.jobId); });
      const job = await jobs.enqueueSignedFile(file);
      const result = await completed(jobs, job.id);
      await cancellation;
      assert.equal(result.state, 'cancelled');
      assert.equal(result.artifactPublished, true);
      assert.equal((await store.get(f.manifest.providerId, f.manifest.version))?.state, 'installed');
      assert.equal(await store.getActiveReference(), null);
      assert.equal(fs.existsSync(jobs.repository.uploadPath(job.id)), false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('reports a registry publication failure as blocked without losing the signed package', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'install-registry-blocked-'));
    try {
      const f = fixture(), store = new FilesystemBrowserPackageStore({ root });
      const jobs = new BrowserPackageInstallJobs(store, { root, trustedPublishers: { acme: f.pub },
        registry: { snapshot: () => { throw new Error('private details'); } } });
      const file = path.join(root, 'browser.zip'); fs.writeFileSync(file, f.bytes);
      const result = await completed(jobs, (await jobs.enqueueSignedFile(file)).id);
      assert.equal(result.state, 'blocked');
      assert.equal(result.artifactPublished, true);
      assert.ok(result.readiness?.blockers.includes('INSTALL_REGISTRY_PUBLICATION_BLOCKED'));
      assert.equal(result.readiness?.registryGeneration, undefined);
      assert.equal(JSON.stringify(result).includes('private details'), false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('reconciles an interrupted publication from exact metadata without claiming readiness', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'install-reconcile-published-'));
    try {
      const f = fixture(), store = new FilesystemBrowserPackageStore({ root });
      const jobs = new BrowserPackageInstallJobs(store, { root, trustedPublishers: { acme: f.pub } });
      const file = path.join(root, 'browser.zip'); fs.writeFileSync(file, f.bytes);
      const result = await completed(jobs, (await jobs.enqueueSignedFile(file)).id);
      const { readiness: _readiness, artifactPublished: _publication, ...base } = result;
      jobs.repository.persist({ ...base, state: 'publishing', progressPercent: 85 });
      const recovered = await jobs.recoverInterruptedJobs();
      assert.equal(recovered[0].state, 'recovery-required');
      assert.equal(recovered[0].artifactPublished, true);
      assert.equal(recovered[0].readiness, undefined);
      assert.equal((await store.get(f.manifest.providerId, f.manifest.version))?.state, 'installed');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});


it('reports declared proxy support without claiming verified egress', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'install-proxy-blocked-'));
  try {
    const f = fixture('host-private-channel-v1'), store = new FilesystemBrowserPackageStore({ root });
    const jobs = new BrowserPackageInstallJobs(store, { root, trustedPublishers: { acme: f.pub }, registry: new BrowserManager(store) });
    const file = path.join(root, 'browser.zip'); fs.writeFileSync(file, f.bytes);
    const result = await completed(jobs, (await jobs.enqueueSignedFile(file)).id);
    assert.equal(result.state, 'blocked');
    assert.equal(result.readiness?.declaredProxyMode, 'host-private-channel-v1');
    assert.equal(result.readiness?.verifiedNetworkSupport, 'unknown');
    assert.ok(result.readiness?.blockers.includes('V3_PROXY_EGRESS_NOT_CERTIFIED'));
    assert.ok(result.readiness?.blockers.includes('V3_COMPATIBILITY_PROBE_NOT_RUN'));
    assert.equal(await store.getActiveReference(), null);
    // The private journal must not accept fabricated readiness or arbitrary secret fields.
    jobs.repository.persist({ ...result, state: 'ready' });
    await assert.rejects(jobs.getJob(result.id), (error: any) => error.code === 'JOB_METADATA_CORRUPT');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
