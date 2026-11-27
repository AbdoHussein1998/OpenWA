import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import type { BrowserPackageV3Manifest } from './browser-package-v3.schema';
import { BrowserInstalledArtifactService } from '../dependencies/browser-installed-artifact.service';
import { BrowserFileBundle } from './browser-file-bundle';
import { parseBrowserPackageV2Manifest, type BrowserPackageV2Manifest } from './browser-package-v2.schema';
import { BrowserPackageInstallJobs } from './browser-install-job.coordinator';
import { FilesystemBrowserPackageStore } from '../package-store/browser-package-store';
import { BrowserArtifactFetcher } from './browser-artifact-fetch.service';
import { LocalBrowserInstallationLeases } from './browser-installation-lease';
import { BrowserPackagePaths } from '../package-store/browser-package-paths';
import type { BrowserInstallationLease, BrowserInstallationLeaseProvider } from '../package-store/browser-package-lock';

function hash(b: Buffer) { return createHash('sha256').update(b).digest('hex'); }
/** No third-party fixture/archiver is needed: generate a minimal standards-compliant ZIP. */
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
const bin = Buffer.from('#!/not-executed\n', 'utf8');
function fixture(opts: { files?: { name: string; data: Buffer; compress?: boolean; unixMode?: number }[]; publisherId?: string; version?: string; legacy?: boolean; downloadable?: boolean } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const legacy: BrowserPackageV2Manifest = {
    schemaVersion: 2, providerId: 'obscura', version: opts.version ?? '1.0.0',
    publisherId: opts.publisherId ?? 'acme', displayName: 'Obscura', pluginApiVersionRange: '1',
    runtimeKind: 'managed-cdp', profileKind: 'isolated-volume',
    platforms: [{ os: process.platform as 'linux', arch: process.arch as 'x64' }],
    files: [{ path: 'payload/browser', sha256: hash(bin), size: bin.length }],
    entrypoint: 'payload/browser', declaredCapabilities: [],
  };
  const { pluginApiVersionRange: _unused, ...common } = legacy;
  const v3: BrowserPackageV3Manifest = { ...common, schemaVersion: 3, pluginApiMajor: 2,
    runtimeKind: 'managed-cdp', profileKind: 'isolated-volume', executableFiles: [legacy.entrypoint],
    managedCdp: { contract: 'openwa-managed-cdp-v1', launchMode: 'standard-adapter-v1',
      discovery: 'attested-loopback-json-version', proxyMode: 'none', profileMode: 'private-persistent-directory' } };
  const remoteArchive = zip([{ name: 'browser', data: bin }]);
  const manifest = opts.legacy ? legacy : opts.downloadable ? { ...v3,
    installation: { mode: 'download', artifacts: [{ id: 'engine', url: 'https://download.example.org/engine.zip',
      sha256: hash(remoteArchive), size: remoteArchive.length, format: 'zip', destination: 'payload/engine' }] },
    files: [...v3.files, { path: 'payload/engine/browser', size: bin.length, sha256: hash(bin), artifactId: 'engine' }],
  } : v3;
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const sig = sign(null, manifestBytes, privateKey);
  const entries = opts.files ?? [
    { name: 'manifest.json', data: manifestBytes },
    { name: 'manifest.sig', data: sig },
    { name: 'payload/browser', data: bin },
  ];
  return { bytes: zip(entries), manifest, remoteArchive, manifestBytes, privateKey, pub: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
}
async function enqueueFile(jobs: BrowserPackageInstallJobs, root: string, bytes: Buffer, key?: string) {
  const file = path.join(root, `fixture-${hash(bytes)}.zip`);
  fs.writeFileSync(file, bytes);
  return jobs.enqueueSignedFile(file, key);
}
async function terminal(jobs: BrowserPackageInstallJobs, id: string) {
  for (let i = 0; i < 200; i++) {
    const job = await jobs.getJob(id);
    if (job && ['complete', 'ready', 'blocked', 'failed', 'cancelled', 'recovery-required'].includes(job.state)) return job;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error('job never reached terminal state');
}

describe('I1 signed browser installer', () => {
  it('installs an immutable version with no feature support declared (capabilities are advisory)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-i1-'));
    try {
      const f = fixture();
      const root = path.join(tmp, 'store');
      const store = new FilesystemBrowserPackageStore({ root });
      const jobs = new BrowserPackageInstallJobs(store, { root, trustedPublishers: { acme: f.pub } });
      const queued = await enqueueFile(jobs, tmp, f.bytes, 'same-request-001');
      const result = await terminal(jobs, queued.id);
      assert.equal(result.state, 'blocked');
      const record = await store.get('obscura', '1.0.0');
      assert.equal(record?.state, 'installed');
      assert.equal(record?.reference.artifactSha256, hash(f.bytes));
      assert.equal(fs.readFileSync(path.join(root, 'artifacts', 'obscura', '1.0.0', 'payload', 'browser'), 'utf8'), bin.toString());
      assert.equal((await enqueueFile(jobs, tmp, f.bytes, 'same-request-001')).id, queued.id);
      assert.equal((await terminal(jobs, queued.id)).state, 'blocked');
      const newer = fixture({ version: '1.0.1' });
      const jobs2 = new BrowserPackageInstallJobs(store, { root, trustedPublishers: { acme: newer.pub } });
      const queued2 = await enqueueFile(jobs2, tmp, newer.bytes);
      assert.equal((await terminal(jobs2, queued2.id)).state, 'blocked');
      assert.ok(await store.get('obscura', '1.0.0'));
      assert.ok(await store.get('obscura', '1.0.1'));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('revalidates identical reinstall without rewriting published bytes or metadata', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-reinstall-'));
    try {
      const f = fixture(); const root = path.join(tmp, 'store');
      const store = new FilesystemBrowserPackageStore({ root });
      const jobs = new BrowserPackageInstallJobs(store, { root, trustedPublishers: { acme: f.pub } });
      const first = await terminal(jobs, (await enqueueFile(jobs, tmp, f.bytes)).id);
      assert.equal(first.state, 'blocked');
      const record = await store.get('obscura', '1.0.0');
      const binary = path.join(root, 'artifacts', 'obscura', '1.0.0', 'payload', 'browser');
      const before = fs.statSync(binary);
      const repeat = await terminal(jobs, (await enqueueFile(jobs, tmp, f.bytes)).id);
      assert.equal(repeat.state, 'blocked'); assert.equal(repeat.artifactPublished, true);
      assert.notEqual(repeat.id, first.id);
      const after = fs.statSync(binary);
      assert.deepEqual([after.ino, after.mtimeMs, after.ctimeMs, after.mode], [before.ino, before.mtimeMs, before.ctimeMs, before.mode]);
      assert.deepEqual(await store.get('obscura', '1.0.0'), record);
      // A differently signed archive for this same provider/version is not an upgrade.
      const changedManifest = Buffer.from(JSON.stringify({ ...f.manifest, displayName: 'Different' }));
      const changed = zip([{ name: 'manifest.json', data: changedManifest }, { name: 'manifest.sig', data: sign(null, changedManifest, f.privateKey) }, { name: 'payload/browser', data: bin }]);
      const conflict = await terminal(jobs, (await enqueueFile(jobs, tmp, changed)).id);
      assert.equal(conflict.state, 'failed'); assert.equal(conflict.failureCode, 'PACKAGE_EXISTS');
      assert.deepEqual(await store.get('obscura', '1.0.0'), record);
      await store.disableVersion(record!.reference);
      const disabled = await terminal(jobs, (await enqueueFile(jobs, tmp, f.bytes)).id);
      assert.equal(disabled.state, 'failed'); assert.equal(disabled.failureCode, 'INVALID_STATE');
      assert.equal((await store.get('obscura', '1.0.0'))?.state, 'disabled');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('rejects untrusted publisher and changed signed content', async () => {
    const f = fixture();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-i1-'));
    try {
      const store = new FilesystemBrowserPackageStore({ root: tmp });
      const unsigned = new BrowserPackageInstallJobs(store, { root: tmp, trustedPublishers: {} });
      await assert.rejects(enqueueFile(unsigned, tmp, f.bytes), (e: any) => e.code === 'PUBLISHER_UNTRUSTED');
      const tampered = Buffer.from(f.bytes);
      tampered[tampered.indexOf(Buffer.from('acme'))] ^= 1;
      const trusted = new BrowserPackageInstallJobs(store, { root: tmp, trustedPublishers: { acme: f.pub } });
      await assert.rejects(enqueueFile(trusted, tmp, tampered));
      assert.equal((await store.get('obscura', '1.0.0')), null);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('rejects traversal, duplicates, symlinks and extreme compression through the streaming parser', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v3-archive-negative-'));
    try {
      const f = fixture();
      const good = path.join(tmp, 'good.zip'); fs.writeFileSync(good, f.bytes);
      const safe = await BrowserFileBundle.open(good);
      assert.equal(await safe.digestSha256(), hash(f.bytes));
      const invalid = [
        { name: '../escape', data: bin },
        { name: 'payload/X', data: bin },
        { name: 'payload/browser', data: bin, unixMode: 0o120777 },
        { name: 'payload/bomb', data: Buffer.alloc(1024 * 1024), compress: true },
      ];
      for (const [i, item] of invalid.entries()) {
        const file = path.join(tmp, `${i}.zip`);
        fs.writeFileSync(file, zip([item, ...(i === 1 ? [{ name: 'payload/x', data: bin }] : []),
          { name: 'manifest.json', data: bin }, { name: 'manifest.sig', data: bin }]));
        await assert.rejects(BrowserFileBundle.open(file));
      }
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('rejects unknown manifest keys and makes catalog URLs fail closed', () => {
    const f = fixture();
    assert.throws(() => parseBrowserPackageV2Manifest({ ...fixture({ legacy: true }).manifest, initScript: 'evil.sh' }));
    assert.throws(() => new BrowserArtifactFetcher([{ id: 'local-test', url: 'http://127.0.0.1/file.zip',
      package: { providerId: 'obscura', version: '1.0.0', artifactSha256: hash(f.bytes), runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' } }]));
    assert.throws(() => new BrowserArtifactFetcher([{ id: 'private-ip', url: 'https://127.0.0.1/file.zip',
      package: { providerId: 'obscura', version: '1.0.0', artifactSha256: hash(f.bytes), runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' } }]));
  });

  it('marks interrupted jobs recovery-required instead of guessing publication succeeded', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-i1-'));
    try {
      const f = fixture();
      const store = new FilesystemBrowserPackageStore({ root: tmp });
      const jobs = new BrowserPackageInstallJobs(store, { root: tmp, trustedPublishers: { acme: f.pub } });
      const now = new Date().toISOString();
      const id = '11111111-1111-1111-1111-111111111111';
      jobs.repository.persist({ id, package: { providerId: 'obscura', version: '1.0.0',
        artifactSha256: hash(f.bytes), runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' },
        state: 'staging', revision: 3, progressPercent: 50, createdAt: now, updatedAt: now }, true);
      const recovered = await jobs.recoverInterruptedJobs();
      assert.equal(recovered.length, 1);
      assert.equal((await jobs.getJob(id))?.state, 'recovery-required');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
  it('rejects a different archive at an already-installed immutable release version', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-i1-'));
    try {
      const first = fixture(), second = fixture();
      const store = new FilesystemBrowserPackageStore({ root: tmp });
      const firstJobs = new BrowserPackageInstallJobs(store, { root: tmp, trustedPublishers: { acme: first.pub } });
      assert.equal((await terminal(firstJobs, (await enqueueFile(firstJobs, tmp, first.bytes)).id)).state, 'blocked');
      const secondJobs = new BrowserPackageInstallJobs(store, { root: tmp, trustedPublishers: { acme: second.pub } });
      const secondJob = await enqueueFile(secondJobs, tmp, second.bytes);
      assert.equal((await terminal(secondJobs, secondJob.id)).state, 'failed');
      assert.equal((await store.get('obscura', '1.0.0'))?.reference.artifactSha256, hash(first.bytes));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('holds an exclusive install lease across the full operation', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-i1-'));
    try {
      const leases = new LocalBrowserInstallationLeases(new BrowserPackagePaths(tmp));
      const jobA = '11111111-1111-1111-1111-111111111111';
      const jobB = '22222222-2222-2222-2222-222222222222';
      const lease = await leases.acquire('obscura/1.0.0', jobA);
      await lease.assertOwned();
      await assert.rejects(leases.acquire('obscura/1.0.0', jobB));
      await lease.renew();
      await lease.release();
      const next = await leases.acquire('obscura/1.0.0', jobB);
      await next.release();
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('honors cancellation before directory publication', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-i1-'));
    try {
      const f = fixture();
      let release!: (lease: BrowserInstallationLease) => void;
      const gate = new Promise<BrowserInstallationLease>(resolve => { release = resolve; });
      const mock: BrowserInstallationLeaseProvider = { scope: 'single-host', acquire: async () => gate };
      const store = new FilesystemBrowserPackageStore({ root: tmp });
      const jobs = new BrowserPackageInstallJobs(store, { root: tmp,
        trustedPublishers: { acme: f.pub }, leases: mock });
      const queued = await enqueueFile(jobs, tmp, f.bytes);
      const cancelled = await jobs.requestCancellation(queued.id);
      assert.equal(cancelled.state, 'cancel-requested');
      release({ fencingToken: 'test-token', jobId: queued.id,
        assertOwned: async () => undefined, renew: async () => undefined, release: async () => undefined });
      assert.equal((await terminal(jobs, queued.id)).state, 'cancelled');
      assert.equal(await store.get('obscura', '1.0.0'), null);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

});


describe('V3-only installation admission', () => {
  it('rejects genuine signed V2 and manifest-only V1 without creating jobs or records', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v3-only-'));
    try {
      const f = fixture({ legacy: true });
      assert.equal(parseBrowserPackageV2Manifest(f.manifest).schemaVersion, 2);
      const store = new FilesystemBrowserPackageStore({ root });
      const jobs = new BrowserPackageInstallJobs(store, { root, trustedPublishers: { acme: f.pub } });
      const legacy = path.join(root, 'legacy.zip'); fs.writeFileSync(legacy, f.bytes);
      const v1 = path.join(root, 'driver.zip'); fs.writeFileSync(v1, zip([{ name: 'manifest.json', data: Buffer.from(JSON.stringify({ schemaVersion: 1, type: 'old-driver' })) }]));
      for (const file of [legacy, v1]) {
        await assert.rejects(jobs.enqueueSignedFile(file), (e: any) => e.code === 'LEGACY_PLUGIN_FORMAT_UNSUPPORTED');
      }
      assert.equal('enqueueSignedBundle' in jobs, false);
      assert.equal('enqueue' in jobs, false);
      assert.equal('saveUpload' in jobs.repository, false);
      assert.equal('readUpload' in jobs.repository, false);
      assert.equal(jobs.repository.list().length, 0);
      assert.equal(await store.get('obscura', '1.0.0'), null);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('rejects omitted/explicit V2 catalog versions before creating jobs', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v3-catalog-only-'));
    try {
      const store = new FilesystemBrowserPackageStore({ root });
      const pinned = { providerId: 'obscura', version: '1.0.0', artifactSha256: 'a'.repeat(64), runtimeKind: 'managed-cdp' as const, profileKind: 'isolated-volume' as const };
      const jobs = new BrowserPackageInstallJobs(store, { root, catalog: [
        { id: 'legacy-default', url: 'https://download.example.org/a.zip', package: pinned },
        { id: 'legacy-explicit', url: 'https://download.example.org/b.zip', package: pinned, schemaVersion: 2 },
      ] });
      for (const id of ['legacy-default', 'legacy-explicit']) await assert.rejects(jobs.enqueueApprovedCatalog(id), (e: any) => e.code === 'LEGACY_PLUGIN_FORMAT_UNSUPPORTED');
      assert.equal(jobs.repository.list().length, 0);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('streams approved V3 catalog jobs and rejects signed V2 bytes disguised as V3 catalog releases', async () => {
    for (const legacy of [false, true]) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v3-catalog-worker-'));
      try {
        const f = fixture({ legacy }), store = new FilesystemBrowserPackageStore({ root });
        const pinned = { providerId: 'obscura', version: '1.0.0', artifactSha256: hash(f.bytes), runtimeKind: 'managed-cdp' as const, profileKind: 'isolated-volume' as const };
        const jobs = new BrowserPackageInstallJobs(store, { root, trustedPublishers: { acme: f.pub }, catalog: [
          { id: 'test-release', url: 'https://download.example.org/a.zip', package: pinned, schemaVersion: 3 },
        ] });
        // Stub only the network transport; actual worker re-verifies signed bytes and publishes.
        const fetcher = (jobs as unknown as { fetcher: BrowserArtifactFetcher }).fetcher;
        let downloaded = false;
        fetcher.fetchToFile = async (id, digest, target) => {
          assert.equal(id, 'test-release'); assert.equal(digest, pinned.artifactSha256);
          fs.writeFileSync(target, f.bytes, { flag: 'wx', mode: 0o600 }); downloaded = true;
        };
        const job = await jobs.enqueueApprovedCatalog('test-release');
        assert.equal(job.source, 'catalog-v3');
        const result = await terminal(jobs, job.id);
        assert.equal(downloaded, true);
        assert.equal(result.state, legacy ? 'failed' : 'blocked');
        if (legacy) {
          assert.equal(result.failureCode, 'LEGACY_PLUGIN_FORMAT_UNSUPPORTED');
          assert.equal(await store.get('obscura', '1.0.0'), null);
        } else assert.equal((await store.get('obscura', '1.0.0'))?.state, 'installed');
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
  });
  it('does not publish old queued uploads or a V2 archive mislabeled as a V3 job', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v3-worker-only-'));
    try {
      const f = fixture({ legacy: true }), store = new FilesystemBrowserPackageStore({ root });
      const jobs = new BrowserPackageInstallJobs(store, { root, trustedPublishers: { acme: f.pub } });
      const now = new Date().toISOString();
      const pinned = { providerId: 'obscura', version: '1.0.0', artifactSha256: hash(f.bytes), runtimeKind: 'managed-cdp' as const, profileKind: 'isolated-volume' as const };
      const processJob = (jobs as unknown as { processJob(id: string): Promise<void> }).processJob.bind(jobs);
      for (const [id, source] of [['11111111-1111-1111-1111-111111111111', 'upload'], ['22222222-2222-2222-2222-222222222222', 'file-v3']] as const) {
        jobs.repository.persist({ id, package: pinned, source, state: 'queued', progressPercent: 0, revision: 0, createdAt: now, updatedAt: now }, true);
        // Historical journal fixture, not a production buffered intake path.
        fs.writeFileSync(jobs.repository.uploadPath(id), f.bytes, { flag: 'wx', mode: 0o600 });
        await processJob(id);
        assert.equal((await jobs.getJob(id))?.failureCode, 'LEGACY_PLUGIN_FORMAT_UNSUPPORTED');
        assert.equal((await jobs.getJob(id))?.state, source === 'upload' ? 'recovery-required' : 'failed');
        if (source === 'upload') assert.ok(fs.existsSync(jobs.repository.uploadPath(id)));
      }
      assert.equal(await store.get('obscura', '1.0.0'), null);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('Phase 4 downloadable job execution', () => {
  for (const source of ['file', 'catalog'] as const) {
    it(`installs a signed downloadable ${source} descriptor and pins manifest bytes`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v3-download-job-'));
      try {
        const f = fixture({ downloadable: true }), store = new FilesystemBrowserPackageStore({ root });
        const pinned = { providerId: 'obscura', version: '1.0.0', artifactSha256: hash(f.bytes),
          runtimeKind: 'managed-cdp' as const, profileKind: 'isolated-volume' as const };
        const jobs = new BrowserPackageInstallJobs(store, { root, trustedPublishers: { acme: f.pub }, catalog: [
          { id: 'download-test', url: 'https://download.example.org/descriptor.zip', package: pinned, schemaVersion: 3 },
        ] });
        const fetcher = (jobs as unknown as { fetcher: BrowserArtifactFetcher }).fetcher;
        fetcher.fetchToFile = async (_id, _digest, target) => { fs.writeFileSync(target, f.bytes, { mode: 0o600, flag: 'wx' }); };
        fetcher.downloadToFile = async req => {
          assert.equal(req.expectedSha256, hash(f.remoteArchive));
          fs.writeFileSync(req.targetFile, f.remoteArchive, { mode: 0o600, flag: 'wx' });
          req.onProgress?.({ attempt: 1, bytesReceived: f.remoteArchive.length, totalBytes: f.remoteArchive.length });
        };
        const queued = source === 'file' ? await enqueueFile(jobs, root, f.bytes) : await jobs.enqueueApprovedCatalog('download-test');
        const result = await terminal(jobs, queued.id);
        assert.equal(result.state, 'blocked', result.failureCode);
        assert.equal(result.download?.bytesReceived, f.remoteArchive.length);
        const record = await store.get('obscura', '1.0.0');
        assert.equal(record?.state, 'installed');
        assert.equal(record?.manifestSha256, hash(f.manifestBytes));
        assert.equal(record?.reference.artifactSha256, hash(f.bytes));
        assert.deepEqual(fs.readFileSync(path.join(root, 'artifacts/obscura/1.0.0/payload/engine/browser')), bin);
        assert.equal(fs.existsSync(jobs.repository.uploadPath(queued.id)), false);
        const installed = new BrowserInstalledArtifactService(store, { root, trustedPublishers: { acme: f.pub } });
        await installed.inspect(record!.reference);
        // A second valid signature from the same publisher cannot substitute metadata for the pinned release.
        const changed = Buffer.from(JSON.stringify({ ...f.manifest, displayName: 'Changed signed display name' }));
        const final = path.join(root, 'artifacts/obscura/1.0.0');
        fs.writeFileSync(path.join(final, 'manifest.json'), changed);
        fs.writeFileSync(path.join(final, 'manifest.sig'), sign(null, changed, f.privateKey));
        await assert.rejects(installed.inspect(record!.reference), (e: any) => e.code === 'ARTIFACT_IDENTITY_CHANGED');
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });
  }
  it('aborts an active dependency download and cleans the stage before cancellation completes', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v3-download-cancel-'));
    try {
      const f = fixture({ downloadable: true }), store = new FilesystemBrowserPackageStore({ root });
      const jobs = new BrowserPackageInstallJobs(store, { root, trustedPublishers: { acme: f.pub } });
      const fetcher = (jobs as unknown as { fetcher: BrowserArtifactFetcher }).fetcher;
      let started!: () => void;
      const ready = new Promise<void>(r => { started = r; });
      fetcher.downloadToFile = async req => {
        fs.writeFileSync(req.targetFile, Buffer.from('partial'), { flag: 'wx', mode: 0o600 });
        await new Promise<void>((_resolve, reject) => {
          req.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          started();
        });
      };
      const job = await enqueueFile(jobs, root, f.bytes);
      await ready;
      await jobs.requestCancellation(job.id);
      assert.equal((await terminal(jobs, job.id)).state, 'cancelled');
      assert.equal((await store.get('obscura', '1.0.0'))?.state, 'failed');
      assert.equal(fs.existsSync(path.join(root, 'artifacts/obscura/1.0.0')), false);
      assert.equal(fs.existsSync(path.join(root, 'staging/obscura/1.0.0')), false);
      assert.equal(fs.existsSync(jobs.repository.uploadPath(job.id)), false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('rejects corrupted remote bytes without publishing a package', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v3-download-corrupt-'));
    try {
      const f = fixture({ downloadable: true }), store = new FilesystemBrowserPackageStore({ root });
      const jobs = new BrowserPackageInstallJobs(store, { root, trustedPublishers: { acme: f.pub } });
      const fetcher = (jobs as unknown as { fetcher: BrowserArtifactFetcher }).fetcher;
      fetcher.downloadToFile = async req => fs.writeFileSync(req.targetFile, Buffer.alloc(f.remoteArchive.length), { flag: 'wx', mode: 0o600 });
      const job = await enqueueFile(jobs, root, f.bytes);
      assert.equal((await terminal(jobs, job.id)).state, 'failed');
      assert.equal((await store.get('obscura', '1.0.0'))?.state, 'failed');
      assert.equal(fs.existsSync(path.join(root, 'artifacts/obscura/1.0.0')), false);
      assert.equal(fs.existsSync(path.join(root, 'staging/obscura/1.0.0')), false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('serializes remote materialization across two active jobs', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v3-download-serial-'));
    try {
      const first = fixture({ downloadable: true, publisherId: 'acme' });
      const second = fixture({ downloadable: true, publisherId: 'beta', version: '1.0.1' });
      const store = new FilesystemBrowserPackageStore({ root });
      const jobs = new BrowserPackageInstallJobs(store, { root, trustedPublishers: { acme: first.pub, beta: second.pub } });
      const fetcher = (jobs as unknown as { fetcher: BrowserArtifactFetcher }).fetcher;
      let entered!: () => void, resume!: () => void;
      const started = new Promise<void>(r => { entered = r; });
      const gate = new Promise<void>(r => { resume = r; });
      let calls = 0;
      fetcher.downloadToFile = async req => {
        calls++;
        if (calls === 1) { entered(); await gate; }
        fs.writeFileSync(req.targetFile, first.remoteArchive, { flag: 'wx', mode: 0o600 });
      };
      const a = await enqueueFile(jobs, root, first.bytes);
      await started;
      const c = await enqueueFile(jobs, root, second.bytes);
      await new Promise(r => setTimeout(r, 150));
      try { assert.equal(calls, 1); }
      finally { resume(); }
      assert.equal((await terminal(jobs, a.id)).state, 'blocked');
      assert.equal((await terminal(jobs, c.id)).state, 'blocked');
      assert.equal(calls, 2);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('preserves ambiguous renamed bytes and requires reconciliation on commit failure', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v3-download-recovery-'));
    try {
      const f = fixture(), store = new FilesystemBrowserPackageStore({ root });
      store.commitInstalled = async () => { throw new Error('simulated journal failure'); };
      const jobs = new BrowserPackageInstallJobs(store, { root, trustedPublishers: { acme: f.pub } });
      const job = await enqueueFile(jobs, root, f.bytes);
      assert.equal((await terminal(jobs, job.id)).state, 'recovery-required');
      assert.equal((await store.get('obscura', '1.0.0'))?.state, 'staged');
      assert.equal(fs.existsSync(path.join(root, 'artifacts/obscura/1.0.0')), true);
      assert.equal(fs.existsSync(jobs.repository.uploadPath(job.id)), true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
