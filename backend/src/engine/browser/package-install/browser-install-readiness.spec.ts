import * as assert from 'node:assert/strict';
import { BrowserInstallReadinessChecks } from './browser-install-readiness';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import type { BrowserPackageStore } from '../package-store/browser-package-store';
import type { BrowserPackageV3Manifest } from './browser-package-v3.schema';
import { BrowserInstalledArtifactService } from '../dependencies/browser-installed-artifact.service';
import type { InstalledArtifactReceipt } from '../dependencies/browser-dependency-contracts';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';

const reference: InstalledBrowserReference = { origin: 'installed-package', providerId: 'fixture',
  version: '1.0.0', artifactSha256: 'a'.repeat(64) };
const receipt: InstalledArtifactReceipt = { schemaVersion: 1, manifestSchemaVersion: 3, reference,
  manifestSha256: 'b'.repeat(64), runtimeKind: 'managed-cdp', entrypointSha256: 'c'.repeat(64),
  host: { os: 'linux', arch: 'x64', abi: 'gnu' }, testedAt: '2026-11-26T00:00:00Z',
  runnableOnHost: true, findings: [], entrypointPath: '/not-executed', ociImage: null };

function fixture(current: InstalledArtifactReceipt = receipt, proxyMode: 'none' | 'host-private-channel-v1' = 'none') {
  return { inspectNativeV3LaunchInputs: async () => ({ receipt: current,
    launchContract: { kind: 'standard-adapter-v1', proxyMode } }) } as unknown as BrowserInstalledArtifactService;
}

describe('V3 installation readiness is not native runtime attestation', () => {
  it('does not promote even a runnable signed artifact when native runtime is absent', async () => {
    const artifacts = fixture();
    const result = await new BrowserInstallReadinessChecks(artifacts).assess(reference, receipt);
    assert.equal(result.hostRunnable, true);
    assert.equal(result.nativeProbe, 'not-run');
    assert.equal(result.verifiedNetworkSupport, 'unknown');
    assert.ok(result.blockers.includes('V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED'));
    assert.ok(result.blockers.includes('V3_NATIVE_SUPERVISOR_NOT_INTEGRATED'));
    assert.ok(result.blockers.includes('V3_PROTECTED_CDP_RELAY_NOT_IMPLEMENTED'));
    assert.ok(result.blockers.includes('V3_COMPATIBILITY_PROBE_NOT_RUN'));
  });
  it('retains proxy and host blockers instead of replacing them with diagnostics', async () => {
    const current: InstalledArtifactReceipt = { ...receipt, runnableOnHost: false, findings: [{ code: 'NATIVE_LIBRARY_MISSING', severity: 'blocker', remedy: 'fixture' }] };
    const result = await new BrowserInstallReadinessChecks(fixture(current, 'host-private-channel-v1')).assess(reference, current);
    assert.equal(result.hostRunnable, false);
    assert.ok(result.blockers.includes('NATIVE_LIBRARY_MISSING'));
    assert.ok(result.blockers.includes('V3_PROXY_EGRESS_NOT_CERTIFIED'));
  });

  it('uses current host observations instead of stale preparation findings', async () => {
    const result = await new BrowserInstallReadinessChecks(fixture({ ...receipt, runnableOnHost: false })).assess(reference, receipt);
    assert.equal(result.hostRunnable, false);
    assert.ok(result.blockers.includes('HOST_NOT_RUNNABLE'));
  });
  it('rejects a changed executable or manifest pin during assessment', async () => {
    for (const current of [{ ...receipt, manifestSha256: 'd'.repeat(64) }, { ...receipt, entrypointSha256: 'd'.repeat(64) }]) {
      await assert.rejects(new BrowserInstallReadinessChecks(fixture(current)).assess(reference, receipt),
        { code: 'INSTALL_READINESS_REFERENCE_MISMATCH' });
    }
  });
  it('rejects a receipt for another artifact or legacy manifest', async () => {
    for (const current of [{ ...receipt, reference: { ...reference, artifactSha256: 'd'.repeat(64) } },
      { ...receipt, manifestSchemaVersion: 2 as const }]) {
      await assert.rejects(new BrowserInstallReadinessChecks(fixture(current)).recheck(reference),
        { code: 'INSTALL_READINESS_REFERENCE_MISMATCH' });
    }
  });
  it('rechecks without requiring preparation or registry mutation', async () => {
    const result = await new BrowserInstallReadinessChecks(fixture()).recheck(reference);
    assert.equal(result.receipt.reference.artifactSha256, reference.artifactSha256);
    assert.equal(result.readiness.nativeProbe, 'not-run');
    assert.ok(result.readiness.blockers.includes('V3_COMPATIBILITY_PROBE_NOT_RUN'));
    assert.equal(result.readiness.registryGeneration, undefined);
  });
});

(process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch) ? describe : describe.skip)('V3 recheck of actual signed files', () => {
  it('verifies the signed files again without changing modes or executing the payload', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-readiness-recheck-'));
    const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    try {
      const bytes = fs.readFileSync('/bin/true'); // never executed
      const manifest: BrowserPackageV3Manifest = {
        schemaVersion: 3, pluginApiMajor: 2, providerId: reference.providerId, version: reference.version,
        publisherId: 'acme', displayName: 'Fixture browser', runtimeKind: 'managed-cdp', profileKind: 'isolated-volume',
        platforms: [{ os: 'linux', arch: process.arch as 'x64' | 'arm64' }], entrypoint: 'payload/adapter',
        executableFiles: ['payload/adapter'], files: [{ path: 'payload/adapter', sha256: digest(bytes), size: bytes.length }],
        declaredCapabilities: [], managedCdp: { contract: 'openwa-managed-cdp-v1', launchMode: 'standard-adapter-v1',
          discovery: 'attested-loopback-json-version', proxyMode: 'none', profileMode: 'private-persistent-directory' },
      };
      const manifestBytes = Buffer.from(JSON.stringify(manifest));
      const { privateKey, publicKey } = generateKeyPairSync('ed25519');
      const store = { get: async () => ({ reference, state: 'installed', runtimeKind: 'managed-cdp',
        profileKind: 'isolated-volume', installDirectory: path.join(root, 'artifacts', reference.providerId, reference.version),
        manifestSha256: digest(manifestBytes) }) } as unknown as BrowserPackageStore;
      const artifacts = new BrowserInstalledArtifactService(store, { root, trustedPublishers: {
        acme: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      } });
      const final = artifacts.paths.artifact(reference.providerId, reference.version);
      fs.mkdirSync(path.join(final, 'payload'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(final, 'manifest.json'), manifestBytes, { mode: 0o600 });
      fs.writeFileSync(path.join(final, 'manifest.sig'), sign(null, manifestBytes, privateKey), { mode: 0o600 });
      const executable = path.join(final, 'payload', 'adapter');
      fs.writeFileSync(executable, bytes, { mode: 0o500 });
      const checks = new BrowserInstallReadinessChecks(artifacts);
      const result = await checks.recheck(reference);
      assert.equal(result.readiness.nativeProbe, 'not-run');
      assert.equal(result.receipt.entrypointSha256, digest(bytes));
      assert.equal(fs.statSync(executable).mode & 0o777, 0o500);
      assert.equal(fs.existsSync(path.join(root, 'dependency-receipts')), false);
      fs.chmodSync(executable, 0o600);
      fs.writeFileSync(executable, Buffer.alloc(bytes.length));
      await assert.rejects(checks.recheck(reference));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
