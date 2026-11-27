import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { BrowserFileBundle } from './browser-file-bundle';
import { BrowserPayloadMaterializer } from './browser-payload-materializer';
import { verifyMaterializedBrowserPayload } from './browser-payload-inventory';
import { parseBrowserPackageV3Manifest, type BrowserPackageV3Manifest } from './browser-package-v3.schema';
import type { BrowserArtifactDownloadRequest } from './browser-artifact-download.types';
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
const adapter = Buffer.from('native-adapter-fixture');
const engine = Buffer.from('raw-browser-fixture');
const resource = Buffer.from('browser-resource-fixture');
type ZipEntry = Parameters<typeof zip>[0][number];
function fixture(root: string, options: { bundled?: boolean; remoteOnly?: boolean; second?: boolean;
  entries?: ZipEntry[]; localEntries?: ZipEntry[]; wrongHash?: boolean; wrongSize?: boolean } = {}) {
  const remote = zip(options.entries ?? [{ name: 'browser', data: engine }, { name: 'resources/data.pak', data: resource, compress: true }]);
  const second = zip([{ name: 'copyright', data: resource }]);
  const files = [
    ...(!options.remoteOnly ? [{ path: 'payload/bin/adapter', size: adapter.length, sha256: hash(adapter) }] : []),
    { path: 'payload/engine/browser', size: engine.length, sha256: options.wrongHash ? hash(adapter) : hash(engine),
      ...(!options.bundled ? { artifactId: 'engine' } : {}) },
    { path: 'payload/engine/resources/data.pak', size: resource.length, sha256: hash(resource),
      ...(!options.bundled ? { artifactId: 'engine' } : {}) },
    ...(options.second ? [{ path: 'payload/licenses/copyright', size: resource.length, sha256: hash(resource), artifactId: 'licenses' }] : []),
  ];
  const entrypoint = options.remoteOnly ? 'payload/engine/browser' : 'payload/bin/adapter';
  const manifest: BrowserPackageV3Manifest = {
    schemaVersion: 3, pluginApiMajor: 2, providerId: 'raw-browser', version: '1.1.0', publisherId: 'acme',
    displayName: 'Raw Browser', runtimeKind: 'managed-cdp', profileKind: 'isolated-volume',
    platforms: [{ os: 'linux', arch: 'x64' }], entrypoint, executableFiles: [entrypoint], files,
    managedCdp: { contract: 'openwa-managed-cdp-v1', launchMode: 'standard-adapter-v1', discovery: 'attested-loopback-json-version',
      proxyMode: 'none', profileMode: 'private-persistent-directory' }, declaredCapabilities: [],
    ...(!options.bundled ? { installation: { mode: 'download' as const, artifacts: [
      { id: 'engine', url: 'https://download.example.org/engine.zip', sha256: hash(remote), size: remote.length + (options.wrongSize ? 1 : 0), format: 'zip' as const, destination: 'payload/engine' },
      ...(options.second ? [{ id: 'licenses', url: 'https://download.example.org/licenses.zip', sha256: hash(second), size: second.length, format: 'zip' as const, destination: 'payload/licenses' }] : []),
    ] } } : {}),
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2));
  const signature = sign(null, manifestBytes, generateKeyPairSync('ed25519').privateKey);
  const file = path.join(root, 'descriptor.zip');
  fs.writeFileSync(file, zip([{ name: 'manifest.json', data: manifestBytes }, { name: 'manifest.sig', data: signature },
    ...(options.localEntries ?? [ ...(!options.remoteOnly ? [{ name: 'payload/bin/adapter', data: adapter }] : []),
      ...(options.bundled ? [{ name: 'payload/engine/browser', data: engine }, { name: 'payload/engine/resources/data.pak', data: resource }] : []) ])]));
  const calls: BrowserArtifactDownloadRequest[] = [];
  const fetcher = { async downloadToFile(request: BrowserArtifactDownloadRequest) {
    calls.push(request);
    const data = request.url.endsWith('licenses.zip') ? second : remote;
    fs.writeFileSync(request.targetFile, data, { flag: 'wx', mode: 0o600 });
    request.onProgress?.({ attempt: 1, bytesReceived: data.length, totalBytes: data.length });
  } };
  return { manifest, manifestBytes, signature, file, fetcher, calls, stage: path.join(root, 'stage') };
}
async function inTemp(run: (root: string) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v3-materialize-'));
  try { await run(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
async function request(f: ReturnType<typeof fixture>) {
  return { bundle: await BrowserFileBundle.open(f.file), manifestBytes: f.manifestBytes, signature: f.signature, stage: f.stage };
}
function noStage(root: string, f: ReturnType<typeof fixture>) {
  assert.equal(fs.existsSync(f.stage), false);
  assert.equal(fs.readdirSync(root).some(name => name.startsWith('.materialize-')), false);
}
const code = (expected: string) => (e: unknown) => (e as { code?: string }).code === expected;

describe('V3 payload materialization', () => {
  it('assembles bundled adapter plus two pinned archives with original signed bytes', () => inTemp(async root => {
    const f = fixture(root, { second: true });
    const progress: string[] = [];
    const out = await new BrowserPayloadMaterializer(f.fetcher).materialize({ ...await request(f),
      onProgress: id => progress.push(id) });
    assert.equal(out.root, f.stage);
    assert.equal(out.payloadBytes, adapter.length + engine.length + 2 * resource.length);
    assert.deepEqual(progress, ['engine', 'licenses']);
    assert.deepEqual(fs.readFileSync(path.join(f.stage, 'manifest.json')), f.manifestBytes);
    assert.deepEqual(fs.readFileSync(path.join(f.stage, 'manifest.sig')), f.signature);
    assert.deepEqual(fs.readFileSync(path.join(f.stage, 'payload/engine/browser')), engine);
    assert.deepEqual(fs.readFileSync(path.join(f.stage, 'payload/engine/resources/data.pak')), resource);
    assert.deepEqual(fs.readFileSync(path.join(f.stage, 'payload/licenses/copyright')), resource);
    assert.deepEqual(fs.readdirSync(root).sort(), ['descriptor.zip', 'stage']);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(f.stage, 'payload/engine/browser')).mode & 0o777, 0o600);
  }));
  it('accepts metadata-only descriptor with all payload files remote', () => inTemp(async root => {
    const f = fixture(root, { remoteOnly: true });
    await new BrowserPayloadMaterializer(f.fetcher).materialize(await request(f));
    assert.equal(f.calls.length, 1);
    assert.deepEqual(fs.readFileSync(path.join(f.stage, 'payload/engine/browser')), engine);
  }));
  it('supports legacy bundled manifests without invoking downloader', () => inTemp(async root => {
    const f = fixture(root, { bundled: true });
    await new BrowserPayloadMaterializer(f.fetcher).materialize(await request(f));
    assert.equal(f.calls.length, 0);
  }));
  it('keeps existing complete-bundle APIs fail-closed for downloadable packages', () => inTemp(async root => {
    const f = fixture(root), bundle = await BrowserFileBundle.open(f.file);
    const manifest = parseBrowserPackageV3Manifest(f.manifest);
    await assert.rejects(bundle.verifyManifestFiles(manifest), code('DOWNLOAD_INSTALL_NOT_IMPLEMENTED'));
    await assert.rejects(bundle.writeVerifiedFiles(manifest, f.stage), code('DOWNLOAD_INSTALL_NOT_IMPLEMENTED'));
  }));
  it('rejects substituted metadata before network activity', () => inTemp(async root => {
    const f = fixture(root), req = await request(f);
    await assert.rejects(new BrowserPayloadMaterializer(f.fetcher).materialize({ ...req, signature: Buffer.alloc(64) }), code('MATERIALIZATION_METADATA_MISMATCH'));
    assert.equal(f.calls.length, 0); noStage(root, f);
  }));
  it('rejects remote-owned file in uploaded descriptor before downloading', () => inTemp(async root => {
    const f = fixture(root, { localEntries: [{ name: 'payload/bin/adapter', data: adapter }, { name: 'payload/engine/browser', data: engine }] });
    await assert.rejects(new BrowserPayloadMaterializer(f.fetcher).materialize(await request(f)), code('BUNDLE_UNDECLARED_ENTRY'));
    assert.equal(f.calls.length, 0); noStage(root, f);
  }));
  it('rejects missing or modified bundled files before downloading', () => inTemp(async root => {
    const f = fixture(root, { localEntries: [{ name: 'payload/bin/adapter', data: Buffer.alloc(adapter.length, 7) }] });
    await assert.rejects(new BrowserPayloadMaterializer(f.fetcher).materialize(await request(f)), code('ARTIFACT_HASH_MISMATCH'));
    assert.equal(f.calls.length, 0); noStage(root, f);
  }));
  for (const [name, entries] of [
    ['undeclared file', [{ name: 'browser', data: engine }, { name: 'resources/data.pak', data: resource }, { name: 'unexpected', data: resource }]],
    ['missing file', [{ name: 'browser', data: engine }]],
    ['traversal', [{ name: '../escape', data: engine }]],
    ['symlink', [{ name: 'browser', data: engine, unixMode: 0o120777 }]],
    ['device', [{ name: 'browser', data: engine, unixMode: 0o060600 }]],
    ['case collision', [{ name: 'browser', data: engine }, { name: 'Browser', data: engine }]],
    ['duplicate entry', [{ name: 'browser', data: engine }, { name: 'browser', data: engine }]],
    ['directory entry', [{ name: 'resources/', data: resource, unixMode: 0o040755 }]],
    ['compression bomb', [{ name: 'browser', data: Buffer.alloc(1024 * 1024), compress: true }]],
    ['incorrect size', [{ name: 'browser', data: Buffer.alloc(1) }, { name: 'resources/data.pak', data: resource }]],
  ] as [string, ZipEntry[]][]) {
    it(`rejects remote ${name} and cleans workspace`, () => inTemp(async root => {
      const f = fixture(root, { entries });
      await assert.rejects(new BrowserPayloadMaterializer(f.fetcher).materialize(await request(f)));
      noStage(root, f); assert.equal(fs.existsSync(path.join(root, 'escape')), false);
    }));
  }
  it('rejects correct archive digest with incorrect signed file digest', () => inTemp(async root => {
    const f = fixture(root, { wrongHash: true });
    await assert.rejects(new BrowserPayloadMaterializer(f.fetcher).materialize(await request(f)), code('ARTIFACT_HASH_MISMATCH'));
    noStage(root, f);
  }));
  it('independently rechecks archive exact size', () => inTemp(async root => {
    const f = fixture(root, { wrongSize: true });
    await assert.rejects(new BrowserPayloadMaterializer(f.fetcher).materialize(await request(f)), code('ARTIFACT_ARCHIVE_SIZE_MISMATCH'));
    noStage(root, f);
  }));
  it('independently rechecks archive SHA-256', () => inTemp(async root => {
    const f = fixture(root);
    const fetcher = { async downloadToFile(r: BrowserArtifactDownloadRequest) {
      await f.fetcher.downloadToFile(r);
      const b = fs.readFileSync(r.targetFile); b[b.indexOf(engine)] ^= 1; fs.writeFileSync(r.targetFile, b);
    } };
    await assert.rejects(new BrowserPayloadMaterializer(fetcher).materialize(await request(f)), code('ARTIFACT_ARCHIVE_HASH_MISMATCH'));
    noStage(root, f);
  }));
  it('cleans earlier artifacts and stage when later download fails', () => inTemp(async root => {
    const f = fixture(root, { second: true });
    const fetcher = { async downloadToFile(r: BrowserArtifactDownloadRequest) {
      await f.fetcher.downloadToFile(r); if (r.url.endsWith('licenses.zip')) throw new Error('network failure');
    } };
    await assert.rejects(new BrowserPayloadMaterializer(fetcher).materialize(await request(f)), /network failure/);
    noStage(root, f);
  }));
  it('honors cancellation before download and after network progress', () => inTemp(async root => {
    const f = fixture(root), controller = new AbortController(); controller.abort();
    await assert.rejects(new BrowserPayloadMaterializer(f.fetcher).materialize({ ...await request(f), signal: controller.signal }), code('JOB_CANCELLED'));
    assert.equal(f.calls.length, 0); noStage(root, f);
    const active = new AbortController();
    await assert.rejects(new BrowserPayloadMaterializer(f.fetcher).materialize({ ...await request(f), signal: active.signal,
      onProgress: () => active.abort() }), code('JOB_CANCELLED'));
    noStage(root, f);
  }));
  it('never removes an existing stage', () => inTemp(async root => {
    const f = fixture(root); fs.mkdirSync(f.stage); fs.writeFileSync(path.join(f.stage, 'sentinel'), 'keep');
    await assert.rejects(new BrowserPayloadMaterializer(f.fetcher).materialize(await request(f)));
    assert.equal(fs.readFileSync(path.join(f.stage, 'sentinel'), 'utf8'), 'keep'); assert.equal(f.calls.length, 0);
  }));
  it('rejects symlink stage parents without writing through them', () => inTemp(async root => {
    if (process.platform === 'win32') return;
    const f = fixture(root); const link = path.join(root, 'link'); fs.symlinkSync(root, link);
    await assert.rejects(new BrowserPayloadMaterializer(f.fetcher).materialize({ ...await request(f), stage: path.join(link, 'stage') }), code('MATERIALIZATION_DIRECTORY_UNSAFE'));
    assert.equal(f.calls.length, 0); noStage(root, f);
  }));
  it('final inventory rejects missing, extra, modified, and linked files', () => inTemp(async root => {
    const f = fixture(root); const out = await new BrowserPayloadMaterializer(f.fetcher).materialize(await request(f));
    const verify = () => verifyMaterializedBrowserPayload(f.stage, out.manifest, f.manifestBytes, f.signature);
    const target = path.join(f.stage, 'payload/engine/browser');
    const extra = path.join(f.stage, 'extra'); fs.writeFileSync(extra, 'unexpected');
    await assert.rejects(verify(), code('ARTIFACT_UNEXPECTED_FILE')); fs.unlinkSync(extra);
    fs.writeFileSync(target, Buffer.alloc(engine.length)); await assert.rejects(verify(), code('ARTIFACT_HASH_MISMATCH'));
    fs.unlinkSync(target); await assert.rejects(verify(), code('ARTIFACT_FILE_MISSING'));
    if (process.platform !== 'win32') {
      fs.symlinkSync(f.file, target); await assert.rejects(verify(), code('ARTIFACT_UNEXPECTED_FILE')); fs.unlinkSync(target);
      fs.linkSync(f.file, target); await assert.rejects(verify(), code('ARTIFACT_FILE_UNSAFE'));
    }
  }));
  it('rejects aggregate payload plus metadata over the extraction budget before download', () => inTemp(async root => {
    const f = fixture(root);
    const manifest = { ...f.manifest, files: f.manifest.files.map(file => ({ ...file,
      size: file.path.endsWith('/browser') ? 1536 * 1024 * 1024 :
        file.path.endsWith('.pak') ? 512 * 1024 * 1024 - adapter.length : file.size })) };
    const manifestBytes = Buffer.from(JSON.stringify(manifest));
    const signature = sign(null, manifestBytes, generateKeyPairSync('ed25519').privateKey);
    fs.writeFileSync(f.file, zip([{ name: 'manifest.json', data: manifestBytes }, { name: 'manifest.sig', data: signature },
      { name: 'payload/bin/adapter', data: adapter }]));
    await assert.rejects(new BrowserPayloadMaterializer(f.fetcher).materialize({ ...await request(f), manifestBytes, signature }),
      code('MATERIALIZATION_SIZE_EXCEEDED'));
    assert.equal(f.calls.length, 0); noStage(root, f);
  }));
  it('rejects a writable-by-others stage parent', () => inTemp(async root => {
    if (process.platform === 'win32') return;
    const f = fixture(root); const unsafe = path.join(root, 'unsafe'); fs.mkdirSync(unsafe, { mode: 0o777 }); fs.chmodSync(unsafe, 0o777);
    await assert.rejects(new BrowserPayloadMaterializer(f.fetcher).materialize({ ...await request(f), stage: path.join(unsafe, 'stage') }),
      code('MATERIALIZATION_DIRECTORY_UNSAFE'));
    assert.equal(f.calls.length, 0); assert.deepEqual(fs.readdirSync(unsafe), []);
  }));
  it('detects modification of an opened archive even with unchanged length', () => inTemp(async root => {
    const f = fixture(root); const req = await request(f);
    const bytes = fs.readFileSync(f.file); bytes[bytes.indexOf(adapter)] ^= 1; fs.writeFileSync(f.file, bytes);
    // Force a different timestamp even on coarse filesystem clocks.
    fs.utimesSync(f.file, new Date(0), new Date(0));
    await assert.rejects(new BrowserPayloadMaterializer(f.fetcher).materialize(req), code('BUNDLE_FILE_CHANGED'));
    assert.equal(f.calls.length, 0); noStage(root, f);
  }));

});
