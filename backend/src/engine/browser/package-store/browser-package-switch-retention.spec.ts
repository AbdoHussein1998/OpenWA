import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { FilesystemBrowserPackageStore } from './browser-package-store';
import { readRollbackProtectedPackages } from './browser-package-switch-retention';

const HASH = 'a'.repeat(64);

describe('P7 rollback package retention', () => {
  let oldCwd: string;
  let root: string;
  beforeEach(async () => { oldCwd = process.cwd(); root = await fs.mkdtemp(path.join(os.tmpdir(), 'openwa-p7-'));
    process.chdir(root); await fs.mkdir('data', { recursive: true }); });
  afterEach(async () => { process.chdir(oldCwd); await fs.rm(root, { recursive: true, force: true }); });
  async function withStoredPackage() {
    const store = new FilesystemBrowserPackageStore({ root: path.join(root, 'packages') });
    const record = await store.reserveInstall({ providerId: 'obscura', version: '0.2.7',
      artifactSha256: HASH, runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' });
    await store.advanceInstall(record.reference, 'validated');
    await store.advanceInstall(record.reference, 'staged');
    const installDir = store.paths.artifact('obscura', '0.2.7');
    await fs.mkdir(installDir, { recursive: true });
    await store.commitInstalled(record.reference, { verifiedArtifactSha256: HASH, installDirectory: installDir });
    return { store, ref: record.reference };
  }
  async function writeJournal(targetVersion = '0.2.7') {
    await fs.writeFile(path.join(root, 'data', '.browser-switch.json'), JSON.stringify({
      journalVersion: 2, phase: 'verified', operationId: 'op-123',
      previous: { type: 'obscura' }, target: { type: 'brave' },
      previousProvider: { reference: { providerId: 'obscura', version: targetVersion,
        origin: 'installed-package', artifactSha256: HASH },
        runtimeKind: 'managed-cdp', profileKind: 'isolated-volume', compatibilityReportSha256: 'b'.repeat(64) },
      targetProvider: { reference: { providerId: 'brave', version: 'built-in', origin: 'built-in' },
        runtimeKind: 'chromium-direct', profileKind: 'chromium-user-data-dir' },
    }));
  }
  it('retains previous package version for rollback even when it is not the active pointer', async () => {
    const { store, ref } = await withStoredPackage();
    await writeJournal();
    expect(readRollbackProtectedPackages()).toHaveLength(1);
    await expect(store.disableVersion(ref)).rejects.toThrow(/referenced by a switch/);
    await expect(store.requestRemoval(ref)).rejects.toThrow(/referenced by a switch/);
  });
  it('fails closed on a corrupt recovery journal', async () => {
    const { store, ref } = await withStoredPackage();
    await fs.writeFile(path.join(root, 'data', '.browser-switch.json'), '{ broken');
    await expect(store.disableVersion(ref)).rejects.toThrow(/journal is unreadable/);
  });
  it('does not hold a package that is not referenced', async () => {
    const { store, ref } = await withStoredPackage();
    await writeJournal('0.2.8');
    expect((await store.disableVersion(ref)).state).toBe('disabled');
  });
  it('blocks deletion when provider pins contradict switch types', async () => {
    const { store, ref } = await withStoredPackage();
    await writeJournal();
    const journal = path.join(root, 'data', '.browser-switch.json');
    const forged = JSON.parse(await fs.readFile(journal, 'utf8'));
    forged.previous.type = 'brave';
    await fs.writeFile(journal, JSON.stringify(forged));
    await expect(store.requestRemoval(ref)).rejects.toThrow(/journal is unreadable/);
  });

  it('blocks removal when a recovery journal exceeds the hard size limit', async () => {
    const { store, ref } = await withStoredPackage();
    await fs.writeFile(path.join(root, 'data', '.browser-switch.json'), 'x'.repeat(65 * 1024));
    await expect(store.disableVersion(ref)).rejects.toThrow(/journal is unreadable/);
  });

  it('rejects symlinked journal parent directories', async () => {
    const { store, ref } = await withStoredPackage();
    await fs.rename(path.join(root, 'data'), path.join(root, 'data-real'));
    await fs.symlink(path.join(root, 'data-real'), path.join(root, 'data'), 'dir');
    await expect(store.disableVersion(ref)).rejects.toThrow(/journal is unreadable/);
  });

  it('rejects symlinked recovery journal files', async () => {
    const { store, ref } = await withStoredPackage();
    const dest = path.join(root, 'data', 'other');
    await fs.writeFile(dest, '{}');
    await fs.symlink(dest, path.join(root, 'data', '.browser-switch.json'));
    await expect(store.disableVersion(ref)).rejects.toThrow(/journal is unreadable/);
  });
});
