import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FilesystemBrowserPackageStore } from './browser-package-store';
import { BrowserPackageStoreError, type BrowserPackageReservation } from './browser-package-metadata';
import { FilesystemBrowserPackageLock } from './browser-package-lock';

const HASH = 'a'.repeat(64);
const REPORT_HASH = 'b'.repeat(64);
const reservation = (version = '1.2.3'): BrowserPackageReservation => ({
  providerId: 'obscura', version, artifactSha256: HASH,
  runtimeKind: 'managed-cdp', profileKind: 'isolated-volume',
});

describe('P6 — durable browser package metadata store', () => {
  let root: string;
  let store: FilesystemBrowserPackageStore;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-p6-'));
    store = new FilesystemBrowserPackageStore({ root });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('reserves immutable provider versions without changing the existing browser registry', async () => {
    const first = await store.reserveInstall(reservation());
    const second = await store.reserveInstall(reservation('1.2.4'));
    expect(first.state).toBe('discovered');
    expect(first.reference).toEqual({ providerId: 'obscura', version: '1.2.3', artifactSha256: HASH, origin: 'installed-package' });
    expect(second.reference.version).toBe('1.2.4');
    expect((await store.listVersions('obscura')).map(record => record.reference.version)).toEqual(['1.2.3', '1.2.4']);
    await expect(store.reserveInstall(reservation())).rejects.toMatchObject({ code: 'PACKAGE_EXISTS' });
    await expect(store.get('obscura', '9.9.9')).resolves.toBeNull();
    expect(await store.getActiveReference()).toBeNull();
  });

  it('enforces each installation stage and requires matching pinned path and digest', async () => {
    const created = await store.reserveInstall(reservation());
    const ref = created.reference;
    await expect(store.markAvailable(ref, 'preflight')).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(store.commitInstalled(ref, { verifiedArtifactSha256: HASH, installDirectory: '/tmp/wrong' }))
      .rejects.toMatchObject({ code: 'INVALID_PACKAGE' });
    await store.advanceInstall(ref, 'validated');
    await store.advanceInstall(ref, 'staged');
    const directory = store.paths.artifact(ref.providerId, ref.version);
    store.paths.ensurePrivateDirectory(directory);
    await expect(store.commitInstalled(ref, {
      verifiedArtifactSha256: REPORT_HASH, installDirectory: directory,
    })).rejects.toMatchObject({ code: 'INVALID_PACKAGE' });
    const installed = await store.commitInstalled(ref, { verifiedArtifactSha256: HASH, installDirectory: directory });
    expect(installed).toMatchObject({ state: 'installed', revision: 3, installDirectory: directory });
    const available = await store.markAvailable(ref, 'process-health-v1');
    expect(available).toMatchObject({ state: 'available', availabilityProbeId: 'process-health-v1' });
    await store.recordCompatibility(ref, {
      verifierVersion: 'compat-v1', reportSha256: REPORT_HASH,
      checkedAt: '2026-11-23T09:00:00.000Z',
    });
    const final = await store.get(ref.providerId, ref.version);
    expect(final).toMatchObject({ state: 'compatible', revision: 5,
      compatibility: { verifierVersion: 'compat-v1', reportSha256: REPORT_HASH } });
    expect(final?.reference).toEqual(ref);
    expect(final?.createdAt).toBe(created.createdAt);
  });

  it('never activates on install; activation is a separate journal-pinned metadata acknowledgement', async () => {
    const { reference } = await store.reserveInstall(reservation());
    await expect(store.recordActivation(reference, 'journal-1', null)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await store.advanceInstall(reference, 'validated');
    await store.advanceInstall(reference, 'staged');
    store.paths.ensurePrivateDirectory(store.paths.artifact(reference.providerId, reference.version));
    await store.commitInstalled(reference, { verifiedArtifactSha256: HASH,
      installDirectory: store.paths.artifact(reference.providerId, reference.version) });
    await store.markAvailable(reference, 'probe-1');
    await store.recordCompatibility(reference, { verifierVersion: 'verifier-v1', reportSha256: REPORT_HASH,
      checkedAt: '2026-11-23T09:00:00.000Z' });
    expect(await store.getActiveReference()).toBeNull();
    await store.recordActivation(reference, 'switch-journal-1', null);
    expect(await store.getActiveReference()).toEqual(reference);
    await expect(store.recordActivation(reference, 'switch-journal-2', null))
      .rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(store.disableVersion(reference)).rejects.toMatchObject({ code: 'PACKAGE_IN_USE' });
    await expect(store.requestRemoval(reference)).rejects.toMatchObject({ code: 'PACKAGE_IN_USE' });
  });

  it('supports bounded failures, quarantine and removal-pending without executing an installer', async () => {
    const { reference } = await store.reserveInstall(reservation());
    await expect(store.markFailed(reference, 'contains token=secret'))
      .rejects.toMatchObject({ code: 'INVALID_PACKAGE' });
    const failed = await store.markFailed(reference, 'SHA256_MISMATCH');
    expect(failed).toMatchObject({ state: 'failed', failureCode: 'SHA256_MISMATCH' });
    await store.quarantineVersion(reference, 'ARTIFACT_UNTRUSTED');
    await store.disableVersion(reference);
    const removal = await store.requestRemoval(reference);
    expect(removal.state).toBe('removal-pending');
    await expect(store.advanceInstall(reference, 'validated'))
      .rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(fs.existsSync(store.paths.artifact(reference.providerId, reference.version))).toBe(false);
  });

  it('serializes two store instances on the same host and refuses a pre-existing lock', async () => {
    const other = new FilesystemBrowserPackageStore({ root });
    const lock = new FilesystemBrowserPackageLock(store.paths);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
    const pending = lock.runExclusive('obscura', async () => { entered(); await wait; });
    await enteredPromise;
    await expect(other.reserveInstall(reservation())).rejects.toMatchObject({ code: 'LOCK_BUSY' });
    release();
    await pending;
    const pair = await Promise.allSettled([store.reserveInstall(reservation()), other.reserveInstall(reservation())]);
    expect(pair.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    expect(pair.filter(item => item.status === 'rejected')).toHaveLength(1);
  });

  it('blocks non-distributed locking in clustered mode', () => {
    expect(() => new FilesystemBrowserPackageStore({ root, clusterMode: true }))
      .toThrow(BrowserPackageStoreError);
    expect(() => new FilesystemBrowserPackageStore({ root, clusterMode: true }))
      .toThrow(/distributed lock/);
  });

  it('rejects path traversal, reserved browser ids, invalid hash and symlinked storage roots', async () => {
    for (const invalid of ['../escaped', 'Brave', 'brave', 'chromium', 'a', 'what/ever']) {
      await expect(store.reserveInstall({ ...reservation(), providerId: invalid }))
        .rejects.toMatchObject({ code: 'INVALID_PACKAGE' });
    }
    await expect(store.reserveInstall({ ...reservation(), version: '../1.2.3' }))
      .rejects.toMatchObject({ code: 'INVALID_PACKAGE' });
    await expect(store.reserveInstall({ ...reservation(), artifactSha256: 'bad' }))
      .rejects.toMatchObject({ code: 'INVALID_PACKAGE' });
    const redirected = path.join(os.tmpdir(), `openwa-p6-symlink-${process.pid}-${Date.now()}`);
    let canCreateSymlinks = true;
    try { fs.symlinkSync(root, redirected, 'dir'); } catch (error) {
      if (['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? ''))
        canCreateSymlinks = false;
      else throw error;
    }
    try {
      if (canCreateSymlinks) {
        const unsafe = new FilesystemBrowserPackageStore({ root: redirected });
        await expect(unsafe.reserveInstall(reservation())).rejects.toMatchObject({ code: 'STORAGE_UNSAFE' });
      }
    } finally { if (canCreateSymlinks) fs.unlinkSync(redirected); }
  });

  it('rejects metadata corruption, injected reference fields and unsafe record symlinks', async () => {
    const { reference } = await store.reserveInstall(reservation());
    const recordPath = store.paths.record(reference.providerId, reference.version);
    const raw = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as Record<string, unknown>;
    raw.credential = 'should not be persisted';
    fs.writeFileSync(recordPath, JSON.stringify(raw));
    await expect(store.get(reference.providerId, reference.version))
      .rejects.toMatchObject({ code: 'CORRUPT_METADATA' });
    fs.unlinkSync(recordPath);
    fs.symlinkSync(path.join(root, 'missing.json'), recordPath);
    await expect(store.get(reference.providerId, reference.version))
      .rejects.toMatchObject({ code: 'STORAGE_UNSAFE' });
  });

  it('does not allow a corrupted active pointer to fall back to a guessed release', async () => {
    await store.reserveInstall(reservation());
    fs.writeFileSync(store.paths.activePointer, '{"schemaVersion":2,"reference":{}}');
    await expect(store.getActiveReference()).rejects.toMatchObject({ code: 'CORRUPT_METADATA' });
  });
});
