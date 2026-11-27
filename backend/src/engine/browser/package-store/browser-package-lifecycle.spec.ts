import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BrowserPackageLifecycle } from './browser-package-lifecycle';
import { FilesystemBrowserPackageStore } from './browser-package-store';
import { BrowserSwitchGate } from '../browser-switch-gate';
import { LocalBrowserInstallationLeases } from '../package-install/browser-installation-lease';
import { BrowserInstallJobRepository } from '../package-install/browser-install-job.repository';
import { LocalBrowserVerificationLeases } from '../compatibility/browser-verification-lease';
import { resolveBrowserProfileNamespace } from '../browser-profile-namespace';

async function fixture(fn: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-lifecycle-'));
  const oldCwd = process.cwd();
  const oldProfile = process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT;
  const oldCluster = process.env.BROWSER_PACKAGE_CLUSTER_MODE;
  process.chdir(root);
  delete process.env.BROWSER_PACKAGE_CLUSTER_MODE;
  process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT = path.join(root, 'profiles');
  try { await fn(await setup(root)); }
  finally {
    process.chdir(oldCwd);
    if (oldProfile === undefined) delete process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT; else process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT = oldProfile;
    if (oldCluster === undefined) delete process.env.BROWSER_PACKAGE_CLUSTER_MODE; else process.env.BROWSER_PACKAGE_CLUSTER_MODE = oldCluster;
    fs.rmSync(root, { recursive: true, force: true });
  }
}
async function setup(root: string) {
  const store = new FilesystemBrowserPackageStore({ root: path.join(root, 'packages') });
  const packageData = { providerId: 'obscura', version: '1.0.0', artifactSha256: 'a'.repeat(64), runtimeKind: 'managed-cdp' as const, profileKind: 'isolated-volume' as const };
  const { reference } = await store.reserveInstall(packageData);
  await store.advanceInstall(reference, 'validated'); await store.advanceInstall(reference, 'staged');
  const artifact = store.paths.artifact(reference.providerId, reference.version);
  fs.mkdirSync(artifact, { recursive: true }); fs.writeFileSync(path.join(artifact, 'binary'), 'immutable');
  await store.commitInstalled(reference, { verifiedArtifactSha256: reference.artifactSha256, installDirectory: artifact });
  const gate = new BrowserSwitchGate();
  const installationLeases = new LocalBrowserInstallationLeases(store.paths);
  const repository = new BrowserInstallJobRepository(store.paths);
  const lifecycle = new BrowserPackageLifecycle(store, { repository, installationLeases }, gate);
  return { root, store, packageData, reference, artifact, gate, installationLeases, repository, lifecycle };
}
function hasCode(code: string) { return (e: any) => e.code === code; }

describe('Phase 9 package lifecycle', () => {
  it('disables idempotently and requests removal without deleting artifact or credentials', () => fixture(async f => {
    const ns = resolveBrowserProfileNamespace(process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT!, f.reference);
    fs.mkdirSync(ns.root, { recursive: true }); fs.writeFileSync(path.join(ns.root, 'credentials'), 'keep');
    const disabled = await f.lifecycle.execute(f.reference, 'disable');
    assert.equal(disabled.record.state, 'disabled');
    assert.equal((await f.lifecycle.execute(f.reference, 'disable')).record.revision, disabled.record.revision);
    const pending = await f.lifecycle.execute(f.reference, 'remove');
    assert.equal(pending.record.state, 'removal-pending');
    assert.equal((await f.lifecycle.execute(f.reference, 'remove')).record.revision, pending.record.revision);
    assert.equal(fs.readFileSync(path.join(f.artifact, 'binary'), 'utf8'), 'immutable');
    assert.equal(fs.readFileSync(path.join(ns.root, 'credentials'), 'utf8'), 'keep');
    assert.equal(f.gate.draining, false);
  }));
  it('requires a trusted verifier and fresh exact revision for re-enable', () => fixture(async f => {
    const disabled = (await f.lifecycle.execute(f.reference, 'disable')).record;
    await assert.rejects(f.lifecycle.execute(f.reference, 'enable'), hasCode('INVALID_STATE'));
    await assert.rejects(f.store.enableVersion(f.reference, disabled.revision - 1), hasCode('INVALID_STATE'));
    await f.lifecycle.execute(f.reference, 'remove');
    await assert.rejects(f.store.enableVersion(f.reference, disabled.revision), hasCode('INVALID_STATE'));
  }));
  it('supports direct logical removal from installed state and rejects incorrect hash', () => fixture(async f => {
    await assert.rejects(f.lifecycle.execute({ ...f.reference, artifactSha256: 'b'.repeat(64) }, 'remove'), hasCode('INVALID_PACKAGE'));
    assert.equal((await f.lifecycle.execute(f.reference, 'remove')).record.state, 'removal-pending');
  }));
  it('refuses active and rollback-pinned versions, even when a journal hash conflicts', () => fixture(async f => {
    await f.store.markAvailable(f.reference, 'probe');
    await f.store.recordCompatibility(f.reference, { verifierVersion: 'v1', reportSha256: 'b'.repeat(64), checkedAt: new Date().toISOString() });
    await f.store.recordActivation(f.reference, 'switch-1', null);
    await assert.rejects(f.lifecycle.execute(f.reference, 'remove'), hasCode('PACKAGE_IN_USE'));
    await f.store.recordDeactivation('switch-2', f.reference);
    fs.mkdirSync('data', { recursive: true });
    fs.writeFileSync('data/.browser-switch.json', JSON.stringify({ journalVersion: 2, phase: 'verified', operationId: 'op-1', previous: { type: 'obscura' }, target: { type: 'brave' }, previousProvider: { reference: { ...f.reference, artifactSha256: 'c'.repeat(64) }, runtimeKind: 'managed-cdp', profileKind: 'isolated-volume', compatibilityReportSha256: 'b'.repeat(64) }, targetProvider: { reference: { origin: 'built-in', providerId: 'brave', version: 'built-in' }, runtimeKind: 'chromium-direct', profileKind: 'chromium-user-data-dir' } }));
    await assert.rejects(f.lifecycle.execute(f.reference, 'disable'), hasCode('PACKAGE_IN_USE'));
  }));
  it('refuses unresolved install and verification leases and releases maintenance fence', () => fixture(async f => {
    const held = await f.installationLeases.acquire('obscura/1.0.0', randomUUID());
    try { await assert.rejects(f.lifecycle.execute(f.reference, 'remove'), hasCode('INSTALLATION_LEASE_BUSY')); }
    finally { await held.release(); }
    const verifier = await new LocalBrowserVerificationLeases(f.store.paths.root).acquire(f.reference, randomUUID());
    try { await assert.rejects(f.lifecycle.execute(f.reference, 'disable'), hasCode('PACKAGE_IN_USE')); }
    finally { await verifier.release(); }
    assert.equal(f.gate.switching, false);
    assert.equal(f.gate.draining, false);
  }));
  it('refuses queued and recovery-required jobs even if no install lease remains', () => fixture(async f => {
    const id = randomUUID(); const now = new Date().toISOString();
    const job = { id, package: f.packageData, state: 'queued' as const, revision: 0, progressPercent: 0, createdAt: now, updatedAt: now };
    f.repository.persist(job, true);
    await assert.rejects(f.lifecycle.execute(f.reference, 'remove'), hasCode('PACKAGE_IN_USE'));
    f.repository.persist({ ...job, state: 'recovery-required' });
    await assert.rejects(f.lifecycle.execute(f.reference, 'disable'), hasCode('PACKAGE_IN_USE'));
  }));
  it('refuses known profile leases, even for historical provider-major namespace', () => fixture(async f => {
    const ns = resolveBrowserProfileNamespace(path.join(f.root, 'data', 'browser-v2-profiles'), f.reference);
    fs.mkdirSync(path.join(ns.root, '.openwa-v2-profile-leases', 'session'), { recursive: true });
    await assert.rejects(f.lifecycle.execute(f.reference, 'remove'), hasCode('PACKAGE_IN_USE'));
  }));
  it('refuses concurrent maintenance or session startup and cluster mode', () => fixture(async f => {
    const done = f.gate.reserveStart();
    try { await assert.rejects(f.lifecycle.execute(f.reference, 'disable')); } finally { done(); }
    const unlock = f.gate.reserveMaintenance();
    try { await assert.rejects(f.lifecycle.execute(f.reference, 'disable')); } finally { unlock(); }
    process.env.BROWSER_PACKAGE_CLUSTER_MODE = 'true';
    await assert.rejects(f.lifecycle.execute(f.reference, 'disable'), hasCode('LOCK_SCOPE_UNSUPPORTED'));
  }));
  it('cleans only old staging, rejects hardlinks, and never deletes installed bytes', () => fixture(async f => {
    if (process.platform !== 'linux') {
      await assert.rejects(f.lifecycle.execute(f.reference, 'cleanup'), hasCode('STORAGE_UNSAFE')); return;
    }
    await f.lifecycle.execute(f.reference, 'disable');
    const stage = f.store.paths.stage(f.reference.providerId, f.reference.version);
    fs.mkdirSync(stage, { recursive: true });
    fs.linkSync(path.join(f.artifact, 'binary'), path.join(stage, 'link'));
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    fs.utimesSync(stage, old, old);
    await assert.rejects(f.lifecycle.execute(f.reference, 'cleanup'), hasCode('ARTIFACT_UNSAFE_NODE'));
    fs.unlinkSync(path.join(stage, 'link')); fs.writeFileSync(path.join(stage, 'scratch'), 'scratch'); fs.utimesSync(stage, old, old);
    assert.equal((await f.lifecycle.execute(f.reference, 'cleanup')).stagingRemoved, true);
    assert.equal((await f.lifecycle.execute(f.reference, 'cleanup')).stagingRemoved, false);
    assert.equal(fs.readFileSync(path.join(f.artifact, 'binary'), 'utf8'), 'immutable');
  }));
});
