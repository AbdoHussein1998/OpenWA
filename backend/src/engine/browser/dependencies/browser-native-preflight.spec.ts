import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BrowserPackageV2Manifest } from '../package-install/browser-package-v2.schema';
import { assessNativeHost } from './browser-native-preflight';

const manifest: BrowserPackageV2Manifest = {
  schemaVersion: 2, providerId: 'test-browser', version: '1.0.0', publisherId: 'test',
  displayName: 'Test', pluginApiVersionRange: '1', runtimeKind: 'managed-cdp',
  profileKind: 'isolated-volume', platforms: [{ os: 'linux', arch: 'x64' }],
  files: [{ path: 'browser', sha256: 'a'.repeat(64), size: 64 }], entrypoint: 'browser',
  declaredCapabilities: [], hostRequirements: { abi: 'gnu', minGlibc: '2.39' },
};
const header = Buffer.alloc(64);
header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
header.writeUInt16LE(62, 18);

function assess(version: string | undefined, requirements = manifest.hostRequirements, libraryRoots?: readonly string[]) {
  return assessNativeHost({ ...manifest, hostRequirements: requirements }, __filename, header, {
    host: { os: 'linux', arch: 'x64', abi: 'gnu', glibcVersion: version },
    mountInfo: '1 0 0:1 / / rw - overlay overlay rw', libraryRoots,
  });
}

describe('native host ABI diagnostics', () => {
  it('reports declared minimum and detected glibc without claiming ELF verification', () => {
    const issue = assess('2.36').findings.find(f => f.code === 'GLIBC_VERSION_TOO_OLD');
    assert.equal(issue?.severity, 'blocker');
    assert.match(issue!.remedy, /Manifest declares minimum glibc 2\.39; detected 2\.36/);
  });

  it('accepts equal and newer versions for the ABI check only', () => {
    for (const version of ['2.39', '2.41', '3.0']) {
      const { findings } = assess(version);
      assert.ok(!findings.some(f => f.code.startsWith('GLIBC_VERSION_')));
      assert.ok(findings.some(f => f.code === 'HOST_SANDBOX_NOT_VERIFIED'));
    }
  });

  it('compares numeric rather than lexical version components', () => {
    assert.ok(assess('2.9').findings.some(f => f.code === 'GLIBC_VERSION_TOO_OLD'));
  });

  it('fails closed on unavailable or malformed detected versions', () => {
    for (const version of [undefined, '', 'unknown', '2.39-extra', '2.NaN']) {
      const issue = assess(version).findings.find(f => f.code === 'GLIBC_VERSION_UNKNOWN');
      assert.equal(issue?.severity, 'blocker');
      assert.match(issue!.remedy, /minimum glibc 2\.39/);
    }
  });

  it('keeps explicit library-root injection deterministic and checks missing declarations', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-preflight-'));
    try {
      const requirements = { abi: 'gnu' as const, nativeLibraries: ['libfixture.so.1'] };
      assert.ok(assess('2.41', requirements, [root]).findings.some(f => f.code === 'NATIVE_LIBRARY_MISSING'));
      fs.writeFileSync(path.join(root, 'libfixture.so.1'), 'presence only; not a verified ELF');
      assert.ok(!assess('2.41', requirements, [root]).findings.some(f => f.code === 'NATIVE_LIBRARY_MISSING'));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('checks the real GNU x64 multiarch directory when available', () => {
    const library = 'libc.so.6';
    if (process.platform !== 'linux' || process.arch !== 'x64' ||
        !fs.existsSync(`/usr/lib/x86_64-linux-gnu/${library}`)) return;
    const requirements = { abi: 'gnu' as const, nativeLibraries: [library] };
    assert.ok(!assess('2.41', requirements).findings.some(f => f.code === 'NATIVE_LIBRARY_MISSING'));
  });
});
