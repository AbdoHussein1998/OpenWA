import * as assert from 'node:assert/strict';
import { parseBrowserPackageV3Manifest, assertBrowserV3HostPlatform } from './browser-package-v3.schema';
import { parseNewBrowserPluginManifest, parseInstallableBrowserPluginManifest } from './browser-plugin-install-policy';
import { parseBrowserPackageManifest } from './browser-package-manifest';
import { browserInstallationMode, bundledBrowserFiles, V3_MAX_COMPRESSED_BYTES, V3_MAX_DOWNLOAD_ARTIFACTS, V3_MAX_EXTRACTED_BYTES, V3_MAX_ENTRY_BYTES } from './browser-installation-source';

const digest = 'a'.repeat(64);
const local = { path: 'payload/bin/adapter', size: 20, sha256: digest };
const remote = { path: 'payload/chromium/chromium', size: 100, sha256: digest, artifactId: 'engine' };
const artifact = { id: 'engine', url: 'https://downloads.example.org/chromium.zip', sha256: digest,
  size: 90, format: 'zip' as const, destination: 'payload/chromium' };
const platform = { os: process.platform, arch: process.arch };
const other = { os: process.platform === 'linux' ? 'win32' : 'linux', arch: 'x64' };
const bundled = { schemaVersion: 3, pluginApiMajor: 2, providerId: 'example-browser', displayName: 'Example', version: '1.1.0',
  publisherId: 'example-publisher', runtimeKind: 'managed-cdp', profileKind: 'isolated-volume', platforms: [platform],
  entrypoint: local.path, executableFiles: [local.path, remote.path], files: [local, { path: remote.path, size: remote.size, sha256: digest }],
  managedCdp: { contract: 'openwa-managed-cdp-v1', launchMode: 'standard-adapter-v1', discovery: 'attested-loopback-json-version', proxyMode: 'none', profileMode: 'private-persistent-directory' }, declaredCapabilities: ['cdp'] };
const downloadable = { ...bundled, installation: { mode: 'download', artifacts: [artifact] }, files: [local, remote] };
const withArtifact = (patch: Record<string, unknown>) => ({ ...downloadable, installation: { mode: 'download', artifacts: [{ ...artifact, ...patch }] } });
const withArtifacts = (artifacts: unknown[]) => ({ ...downloadable, installation: { mode: 'download', artifacts } });
const code = (expected: string) => (e: unknown) => !!e && typeof e === 'object' && 'code' in e && e.code === expected;
function rejects(raw: unknown, expected: string) { assert.throws(() => parseBrowserPackageV3Manifest(raw), code(expected)); }

describe('V3 installation source contract', () => {
  it('preserves implicit and explicit bundled mode and original manifest bytes', () => {
    for (const raw of [bundled, { ...bundled, installation: { mode: 'bundled' } }]) {
      const before = JSON.stringify(raw);
      const parsed = parseInstallableBrowserPluginManifest(raw);
      assert.equal(browserInstallationMode(parsed), 'bundled');
      assert.deepEqual(bundledBrowserFiles(parsed), raw.files);
      assert.equal(JSON.stringify(parsed), before);
      assert.equal(parseBrowserPackageManifest(raw).schemaVersion, 3);
    }
  });
  it('parses a signed-inventory download descriptor with host admission', () => {
    const parsed = parseNewBrowserPluginManifest(downloadable);
    assert.equal(browserInstallationMode(parsed), 'download');
    assert.deepEqual(bundledBrowserFiles(parsed), [local]);
    assert.deepEqual(parsed.files, downloadable.files);
    assert.deepEqual(parseInstallableBrowserPluginManifest(downloadable), parsed);
  });
  it('separates structural inspection from current host admission', () => {
    const foreign = { ...bundled, platforms: [other] };
    const parsed = parseNewBrowserPluginManifest(foreign);
    assertBrowserV3HostPlatform(parsed, other);
    assert.throws(() => assertBrowserV3HostPlatform(parsed), code('PLATFORM_UNSUPPORTED'));
    assert.throws(() => parseInstallableBrowserPluginManifest(foreign), code('PLATFORM_UNSUPPORTED'));
    assert.throws(() => parseBrowserPackageManifest(foreign), code('PLATFORM_UNSUPPORTED'));
    rejects({ ...downloadable, platforms: [platform, other] }, 'MANIFEST_DOWNLOAD_PLATFORM_INVALID');
    rejects({ ...bundled, platforms: [{ os: [platform.os], arch: platform.arch }] }, 'MANIFEST_PLATFORM_INVALID');
  });
  it('rejects legacy installations and unknown or executable installation hooks', () => {
    for (const schemaVersion of [1, 2]) assert.throws(() => parseNewBrowserPluginManifest({ schemaVersion }), code('LEGACY_PLUGIN_FORMAT_UNSUPPORTED'));
    rejects({ ...downloadable, installScript: 'install.sh' }, 'MANIFEST_FIELDS_INVALID');
    rejects({ ...downloadable, installation: { ...downloadable.installation, command: 'bash install.sh' } }, 'MANIFEST_INSTALLATION_FIELDS_INVALID');
    rejects(withArtifact({ args: ['--no-sandbox'] }), 'MANIFEST_INSTALLATION_FIELDS_INVALID');
    rejects({ ...bundled, installation: { mode: 'script' } }, 'MANIFEST_INSTALLATION_MODE_INVALID');
    rejects({ ...bundled, installation: null }, 'MANIFEST_INSTALLATION_INVALID');
  });
  it('requires a bounded exact archive digest, size and supported format', () => {
    for (const sha256 of ['bad', digest.toUpperCase(), [digest]]) rejects(withArtifact({ sha256 }), 'MANIFEST_DOWNLOAD_DIGEST_INVALID');
    for (const size of [0, -1, 1.5, '90', V3_MAX_COMPRESSED_BYTES + 1]) rejects(withArtifact({ size }), 'MANIFEST_DOWNLOAD_SIZE_INVALID');
    for (const format of ['tar.xz', 'deb', 'exe']) rejects(withArtifact({ format }), 'MANIFEST_DOWNLOAD_FORMAT_UNSUPPORTED');
    rejects(withArtifacts([]), 'MANIFEST_DOWNLOAD_ARTIFACTS_INVALID');
    rejects(withArtifacts(Array(V3_MAX_DOWNLOAD_ARTIFACTS + 1).fill(artifact)), 'MANIFEST_DOWNLOAD_ARTIFACTS_INVALID');
    rejects(withArtifacts([artifact, { ...artifact, destination: 'payload/extra' }]), 'MANIFEST_DOWNLOAD_ID_INVALID');
    rejects(withArtifacts([{ ...artifact, size: V3_MAX_COMPRESSED_BYTES }, { ...artifact, id: 'extra', destination: 'payload/extra' }]), 'MANIFEST_DOWNLOAD_TOTAL_SIZE_INVALID');
  });
  it('rejects unsafe URL syntax without doing network I/O', () => {
    for (const url of ['http://example.org/a.zip', 'file:///tmp/a.zip', 'https://user:pass@example.org/a', 'https://example.org:444/a', 'https://127.0.0.1/a', 'https://[::1]/a', 'https://localhost/a', 'https://host.internal/a', 'https://example.org/a#x', 'https://example.org/a\n', 'https://example.org\\a']) rejects(withArtifact({ url }), 'MANIFEST_DOWNLOAD_URL_INVALID');
  });
  it('requires disjoint safe destination subtrees and exact file ownership', () => {
    rejects(withArtifact({ destination: undefined }), 'ARCHIVE_PATH_UNSAFE');
    rejects(withArtifact({ destination: '../outside' }), 'ARCHIVE_PATH_UNSAFE');
    rejects(withArtifact({ destination: 'other/engine' }), 'MANIFEST_DOWNLOAD_DESTINATION_INVALID');
    rejects(withArtifacts([artifact, { ...artifact, id: 'extra', destination: 'payload/Chromium/assets' }]), 'MANIFEST_DOWNLOAD_DESTINATION_CONFLICT');
    rejects({ ...downloadable, files: [local, { ...remote, artifactId: 'unknown' }] }, 'MANIFEST_FILE_SOURCE_INVALID');
    rejects({ ...downloadable, files: [local, { ...remote, path: 'payload/other/chromium' }] }, 'MANIFEST_FILE_SOURCE_INVALID');
    rejects({ ...downloadable, files: [local, { ...remote, path: 'payload/Chromium/chromium' }] }, 'MANIFEST_FILE_SOURCE_INVALID');
    rejects({ ...downloadable, files: [...downloadable.files, { ...local, path: 'payload/chromium/extra' }] }, 'MANIFEST_FILE_SOURCE_CONFLICT');
    rejects({ ...downloadable, files: [local, { ...remote, artifactId: undefined }] }, 'MANIFEST_FILE_SOURCE_INVALID');
    rejects(withArtifacts([artifact, { ...artifact, id: 'extra', destination: 'payload/extra' }]), 'MANIFEST_DOWNLOAD_ARTIFACT_UNUSED');
    rejects({ ...bundled, files: [local, remote] }, 'MANIFEST_FILE_SOURCE_INVALID');
    rejects({ ...bundled, installation: { mode: 'bundled' }, files: [local, remote] }, 'MANIFEST_FILE_SOURCE_INVALID');
  });
  it('allows multiple disjoint archives and remote executables with a complete signed inventory', () => {
    const extra = { ...remote, path: 'payload/licenses/license.txt', artifactId: 'licenses' };
    const parsed = parseBrowserPackageV3Manifest({ ...downloadable, files: [...downloadable.files, extra], installation: {
      mode: 'download', artifacts: [artifact, { ...artifact, id: 'licenses', destination: 'payload/licenses' }] } });
    assert.equal(parsed.files.length, 3);
    assert.ok(parsed.executableFiles.includes(remote.path));
  });
  it('rejects path collisions, case aliases, invalid entrypoint and total payload overflow', () => {
    for (const files of [[...bundled.files, { ...local, path: local.path + '/child' }], [{ ...local, path: local.path + '/child' }, ...bundled.files], [...bundled.files, { ...local, path: 'payload/BIN/another' }]]) rejects({ ...bundled, files }, 'MANIFEST_FILE_PATH_CONFLICT');
    rejects({ ...downloadable, entrypoint: 'payload/chromium/absent' }, 'MANIFEST_ENTRYPOINT_INVALID');
    rejects({ ...downloadable, files: [{ ...local, size: V3_MAX_ENTRY_BYTES }, { ...remote, size: V3_MAX_EXTRACTED_BYTES - V3_MAX_ENTRY_BYTES + 1 }] }, 'MANIFEST_TOTAL_SIZE_INVALID');
  });
});
