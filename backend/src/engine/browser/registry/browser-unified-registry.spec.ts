import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserManager } from '../browser.manager';
import { BrowserSelectionService } from '../browser-selection.service';
import { FilesystemBrowserPackageStore } from '../package-store/browser-package-store';
import type { BrowserPackageRecord } from '../package-store/browser-package-metadata';

jest.mock('../browser-driver-plugin', () => ({
  ...jest.requireActual('../browser-driver-plugin'), readInstalledBrowserDrivers: () => [],
}));

const hash = 'a'.repeat(64);
async function publish(store: FilesystemBrowserPackageStore, version: string) {
  const { reference } = await store.reserveInstall({ providerId: 'example-browser', version,
    artifactSha256: hash, runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' });
  await store.advanceInstall(reference, 'validated');
  await store.advanceInstall(reference, 'staged');
  const installDirectory = store.paths.artifact(reference.providerId, version);
  store.paths.ensurePrivateDirectory(installDirectory);
  await store.commitInstalled(reference, { verifiedArtifactSha256: hash, installDirectory });
  return reference;
}

describe('Consolidation phase 3 — unified registry', () => {
  let root: string;
  let store: FilesystemBrowserPackageStore;
  let manager: BrowserManager;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-registry-'));
    store = new FilesystemBrowserPackageStore({ root });
    manager = new BrowserManager(store);
  });
  afterEach(() => { manager.onModuleDestroy(); fs.rmSync(root, { recursive: true, force: true }); });

  it('publishes a committed package automatically without activation, preserving older snapshots', async () => {
    const first = manager.snapshot();
    const ref = await publish(store, '1.0.0');
    const second = manager.snapshot();
    expect(second.generation).toBeGreaterThan(first.generation);
    expect(first.entries).toHaveLength(2);
    expect(second.resolveReference(ref).readiness).toBe('verification-required');
    expect(second.has(ref.providerId)).toBe(false);
    expect(await store.getActiveReference()).toBeNull();
    expect(Object.isFrozen(second.entries)).toBe(true);
    expect(Object.isFrozen(second.resolveReference(ref).descriptor.reference)).toBe(true);
  });

  it('allows parallel versions but never resolves a wrong hash or an unversioned ID', async () => {
    const a = await publish(store, '1.0.0');
    const b = await publish(store, '1.1.0');
    const view = manager.snapshot();
    expect(view.resolveReference(a).descriptor.reference).toEqual(a);
    expect(view.resolveReference(b).descriptor.reference).toEqual(b);
    expect(() => view.resolveReference({ ...a, artifactSha256: 'b'.repeat(64) })).toThrow('BROWSER_REFERENCE_NOT_REGISTERED');
    expect(() => new BrowserSelectionService(manager).select({ browser: { type: a.providerId } }, { profileBasePath: root })).toThrow('no registered driver');
  });

  it('does not expose reservations or claim verified capabilities from metadata', async () => {
    const pending = await store.reserveInstall({ providerId: 'pending-browser', version: '1.0.0', artifactSha256: hash,
      runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' });
    expect(() => manager.snapshot().resolveReference(pending.reference)).toThrow();
    const ref = await publish(store, '1.0.0');
    await store.markAvailable(ref, 'probe');
    await store.recordCompatibility(ref, { verifierVersion: 'v1', reportSha256: hash, checkedAt: new Date().toISOString() });
    expect(manager.snapshot().resolveReference(ref)).toMatchObject({ readiness: 'recorded-evidence', verifiedNetworkSupport: 'unknown' });
    await store.reassessCompatibility(ref, 'probe2', null);
    expect(manager.snapshot().resolveReference(ref).readiness).toBe('verification-required');
  });

  it('retains direct recovery while failing closed on corrupt metadata', async () => {
    const ref = await publish(store, '1.0.0');
    const first = manager.snapshot();
    fs.writeFileSync(store.paths.record(ref.providerId, ref.version), '{bad json');
    manager.reloadInstalled();
    const view = manager.snapshot();
    expect(view.packageCatalogError).toBe('PACKAGE_CATALOG_UNAVAILABLE');
    expect(() => view.resolveReference(ref)).toThrow('PACKAGE_CATALOG_UNAVAILABLE');
    expect(view.has('brave')).toBe(true);
    expect(first.resolveReference(ref).packageState).toBe('installed');
  });

  it('rejects duplicate releases and cross-origin collisions as a complete installed catalog', async () => {
    const ref = await publish(store, '1.0.0');
    const record = (await store.get(ref.providerId, ref.version))!;
    for (const records of [[record, { ...record, reference: { ...ref, artifactSha256: 'b'.repeat(64) } }],
      [{ ...record, reference: { ...ref, providerId: 'brave' } }]] as BrowserPackageRecord[][]) {
      const collision = new BrowserManager({ listRecords: () => records, subscribeCatalog: () => () => {} });
      expect(collision.snapshot().packageCatalogError).toBe('PACKAGE_CATALOG_UNAVAILABLE');
      expect(collision.snapshot().entries).toHaveLength(2);
      collision.onModuleDestroy();
    }
  });

  it('refreshes disabled package state and rebuilds the catalog from disk after restart', async () => {
    const ref = await publish(store, '1.0.0');
    await store.disableVersion(ref);
    expect(manager.snapshot().resolveReference(ref).readiness).toBe('blocked');
    const restarted = new BrowserManager(new FilesystemBrowserPackageStore({ root }));
    expect(restarted.snapshot().resolveReference(ref).packageState).toBe('disabled');
    restarted.onModuleDestroy();
  });
});
