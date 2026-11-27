import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import {
  BrowserPackageStoreError, type BrowserPackageRecord, type BrowserPackageReservation,
  type InstalledBrowserReference, type BrowserCompatibilityEvidence,
  assertPackageIdentity, assertPackageTransition, assertSha256, assertFailureCode,
  assertProbeId, assertCompatibilityEvidence, parseBrowserPackageRecord, validateReservation,
} from './browser-package-metadata';
import { BrowserPackagePaths } from './browser-package-paths';
import { readRollbackProtectedPackages } from './browser-package-switch-retention';
import { resolveBrowserProfileNamespace } from '../browser-profile-namespace';
import { LocalBrowserInstallationLeases } from '../package-install/browser-installation-lease';
import { LocalBrowserVerificationLeases } from '../compatibility/browser-verification-lease';
import { BrowserInstallJobRepository } from '../package-install/browser-install-job.repository';
import { isTerminalBrowserInstallState } from './browser-install-job';
import { assertSafeArtifactRemoval, syncRemovalDirectory } from './browser-package-removal-safety';
import { FilesystemBrowserPackageLock, type BrowserPackageMetadataLock } from './browser-package-lock';

export interface BrowserPackageStore {
  get(providerId: string, version: string): Promise<BrowserPackageRecord | null>;
  listVersions(providerId: string): Promise<readonly BrowserPackageRecord[]>;
  reserveInstall(input: BrowserPackageReservation): Promise<BrowserPackageRecord>;
  advanceInstall(reference: InstalledBrowserReference, next: 'validated' | 'staged'): Promise<BrowserPackageRecord>;
  commitInstalled(reference: InstalledBrowserReference, receipt: {
    readonly verifiedArtifactSha256: string;
    readonly installDirectory: string;
    readonly manifestSha256?: string;
  }): Promise<BrowserPackageRecord>;
  markAvailable(reference: InstalledBrowserReference, probeId: string): Promise<BrowserPackageRecord>;
  recordCompatibility(reference: InstalledBrowserReference, evidence: BrowserCompatibilityEvidence): Promise<BrowserPackageRecord>;
  /** Reverification may revoke a stale/unsafe certificate without deleting the installed artifact. */
  reassessCompatibility(reference: InstalledBrowserReference, probeId: string,
    evidence: BrowserCompatibilityEvidence | null): Promise<BrowserPackageRecord>;
  markFailed(reference: InstalledBrowserReference, failureCode: string): Promise<BrowserPackageRecord>;
  quarantineVersion(reference: InstalledBrowserReference, failureCode: string): Promise<BrowserPackageRecord>;
  disableVersion(reference: InstalledBrowserReference): Promise<BrowserPackageRecord>;
  enableVersion(reference: InstalledBrowserReference, expectedRevision: number): Promise<BrowserPackageRecord>;
  requestRemoval(reference: InstalledBrowserReference): Promise<BrowserPackageRecord>;
  /** Trusted backend-only physical GC; never expose a caller-supplied verifier through HTTP. */
  finalizeRemoval?(reference: InstalledBrowserReference,
    assertNoOwnedProcesses: () => Promise<void>, durableProfileRoot: string): Promise<void>;
  getActiveReference(): Promise<InstalledBrowserReference | null>;
  /** Metadata acknowledgement only, called AFTER the P7 safe-switch journal is committed. */
  recordActivation(reference: InstalledBrowserReference, switchJournalId: string,
    expectedPrevious: InstalledBrowserReference | null): Promise<void>;
  /** Restore a legacy V1 selection after verified V2 -> V1 rollback. */
  recordDeactivation(switchJournalId: string, expectedPrevious: InstalledBrowserReference): Promise<void>;
}

export const BROWSER_PACKAGE_STORE = Symbol('BROWSER_PACKAGE_STORE');

interface ActivePointer {
  readonly schemaVersion: 2;
  readonly reference: InstalledBrowserReference;
  readonly switchJournalId: string;
  readonly activatedAt: string;
}

/**
 * Durable, single-host metadata implementation. NO binary download, extraction,
 * install hook, npm/apt invocation, browser launch or profile access occurs here.
 * Filesystem locks cover short writes only, NOT the lifetime of install jobs.
 * A cluster MUST inject a distributed lock provider before enabling writes.
 */
export class FilesystemBrowserPackageStore implements BrowserPackageStore {
  readonly paths: BrowserPackagePaths;
  private readonly lock: BrowserPackageMetadataLock;
  private readonly catalogListeners = new Set<() => void>();

  /** Same-process publication notification; observers cannot undo a durable write. */
  subscribeCatalog(listener: () => void): () => void {
    this.catalogListeners.add(listener);
    return () => { this.catalogListeners.delete(listener); };
  }

  private notifyCatalog(): void {
    for (const listener of this.catalogListeners) {
      try { listener(); } catch { /* Observer failure is not a package transaction failure. */ }
    }
  }

  /** Bounded metadata-only inventory; never read manifests or start executables. */
  listRecords(): readonly BrowserPackageRecord[] {
    const root = this.paths.metadataRoot;
    this.paths.assertNoSymlink(root);
    if (!fs.existsSync(root)) return Object.freeze([]);
    const parents = fs.readdirSync(root, { withFileTypes: true });
    if (parents.length > 256) throw new BrowserPackageStoreError('CORRUPT_METADATA', 'Too many package providers');
    const result: BrowserPackageRecord[] = [];
    for (const parent of parents.sort((a, b) => a.name.localeCompare(b.name))) {
      if (parent.isSymbolicLink() || !parent.isDirectory())
        throw new BrowserPackageStoreError('CORRUPT_METADATA', 'Invalid package provider directory');
      result.push(...this.readVersions(parent.name));
    }
    return Object.freeze(result);
  }

  constructor(options: {
    readonly root?: string;
    readonly lock?: BrowserPackageMetadataLock;
    readonly clusterMode?: boolean;
  } = {}) {
    this.paths = new BrowserPackagePaths(options.root);
    this.lock = options.lock ?? new FilesystemBrowserPackageLock(this.paths);
    if (options.clusterMode && this.lock.scope !== 'distributed') {
      throw new BrowserPackageStoreError('LOCK_SCOPE_UNSUPPORTED',
        'Cluster installation metadata requires a distributed lock implementation');
    }
  }

  private readJsonFile(file: string): unknown | null {
    this.paths.assertNoSymlink(file);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024 || stat.size < 2)
      throw new BrowserPackageStoreError('CORRUPT_METADATA', 'Invalid metadata file');
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { throw new BrowserPackageStoreError('CORRUPT_METADATA', 'Corrupt metadata JSON'); }
  }

  private writeAtomically(file: string, value: unknown, exclusive: boolean): void {
    const parent = path.dirname(file);
    this.paths.ensurePrivateDirectory(parent);
    const temporary = path.join(parent, `.${path.basename(file)}.${randomUUID()}.tmp`);
    const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8');
    if (bytes.length > 16 * 1024) throw new BrowserPackageStoreError('INVALID_PACKAGE', 'Package metadata too large');
    let descriptor: number | undefined;
    try {
      descriptor = fs.openSync(temporary, 'wx', 0o600);
      fs.writeFileSync(descriptor, bytes);
      fs.fsyncSync(descriptor);
      fs.closeSync(descriptor);
      descriptor = undefined;
      if (exclusive) fs.linkSync(temporary, file);
      else fs.renameSync(temporary, file);
      // Best-effort directory durability; on Windows fsync on a directory may
      // not be supported. The file itself is synced before publication.
      try {
        const dirFd = fs.openSync(parent, 'r');
        try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
      } catch { /* Platform may disallow directory fsync */ }
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
      try { fs.unlinkSync(temporary); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }

  private verifiedReference(reference: InstalledBrowserReference): void {
    assertPackageIdentity(reference.providerId, reference.version);
    assertSha256(reference.artifactSha256);
    if (reference.origin !== 'installed-package')
      throw new BrowserPackageStoreError('INVALID_PACKAGE', 'Only installed-package references can be updated');
  }

  async get(providerId: string, version: string): Promise<BrowserPackageRecord | null> {
    return this.readRecord(providerId, version);
  }

  private readRecord(providerId: string, version: string): BrowserPackageRecord | null {
    const location = this.paths.record(providerId, version);
    const raw = this.readJsonFile(location);
    if (raw === null) return null;
    const record = parseBrowserPackageRecord(raw);
    if (record.reference.providerId !== providerId || record.reference.version !== version ||
        (record.installDirectory !== null && record.installDirectory !== this.paths.artifact(providerId, version)))
      throw new BrowserPackageStoreError('CORRUPT_METADATA', 'Package record filename or install directory mismatch');
    return record;
  }

  async listVersions(providerId: string): Promise<readonly BrowserPackageRecord[]> {
    return this.readVersions(providerId);
  }

  private readVersions(providerId: string): readonly BrowserPackageRecord[] {
    assertPackageIdentity(providerId, '0.0.0');
    const directory = path.join(this.paths.metadataRoot, providerId);
    this.paths.assertNoSymlink(directory);
    if (!fs.existsSync(directory)) return Object.freeze([]);
    const entries = fs.readdirSync(directory).filter(name => name.endsWith('.json')).sort();
    if (entries.length > 256) throw new BrowserPackageStoreError('CORRUPT_METADATA', 'Too many package versions');
    const records: BrowserPackageRecord[] = [];
    for (const name of entries) {
      const version = name.slice(0, -5);
      const record = this.readRecord(providerId, version);
      if (!record) throw new BrowserPackageStoreError('CORRUPT_METADATA', 'Package record disappeared');
      records.push(record);
    }
    return Object.freeze(records);
  }

  async reserveInstall(input: BrowserPackageReservation): Promise<BrowserPackageRecord> {
    const reference = validateReservation(input);
    return this.lock.runExclusive(reference.providerId, async () => {
      if (await this.get(reference.providerId, reference.version))
        throw new BrowserPackageStoreError('PACKAGE_EXISTS', 'Browser package release already reserved');
      const now = new Date().toISOString();
      const record: BrowserPackageRecord = {
        schemaVersion: 2, reference, runtimeKind: input.runtimeKind,
        profileKind: input.profileKind, state: 'discovered', revision: 0,
        createdAt: now, updatedAt: now, installDirectory: null,
      };
      try { this.writeAtomically(this.paths.record(reference.providerId, reference.version), record, true); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST')
          throw new BrowserPackageStoreError('PACKAGE_EXISTS', 'Browser package release already reserved');
        throw error;
      }
      this.notifyCatalog();
      return record;
    });
  }

  private async mutate(reference: InstalledBrowserReference,
    change: (record: BrowserPackageRecord) => BrowserPackageRecord): Promise<BrowserPackageRecord> {
    this.verifiedReference(reference);
    return this.lock.runExclusive(reference.providerId, async () => {
      const record = await this.get(reference.providerId, reference.version);
      if (!record) throw new BrowserPackageStoreError('PACKAGE_NOT_FOUND', 'Browser package release not found');
      if (record.reference.artifactSha256 !== reference.artifactSha256)
        throw new BrowserPackageStoreError('INVALID_PACKAGE', 'Package artifact hash mismatch');
      const proposed = change(record);
      if (proposed === record) return record;
      const next: BrowserPackageRecord = {
        ...proposed, revision: record.revision + 1,
        createdAt: record.createdAt, updatedAt: new Date().toISOString(),
        reference: record.reference, runtimeKind: record.runtimeKind, profileKind: record.profileKind,
      };
      this.writeAtomically(this.paths.record(reference.providerId, reference.version), next, false);
      this.notifyCatalog();
      return next;
    });
  }

  private advance(record: BrowserPackageRecord, state: BrowserPackageRecord['state']): BrowserPackageRecord {
    assertPackageTransition(record.state, state);
    return { ...record, state };
  }

  async advanceInstall(reference: InstalledBrowserReference, next: 'validated' | 'staged'): Promise<BrowserPackageRecord> {
    return this.mutate(reference, record => this.advance(record, next));
  }

  async commitInstalled(reference: InstalledBrowserReference, receipt: {
    readonly verifiedArtifactSha256: string;
    readonly installDirectory: string;
    readonly manifestSha256?: string;
  }): Promise<BrowserPackageRecord> {
    this.verifiedReference(reference);
    if (!receipt || receipt.verifiedArtifactSha256 !== reference.artifactSha256 ||
        receipt.installDirectory !== this.paths.artifact(reference.providerId, reference.version))
      throw new BrowserPackageStoreError('INVALID_PACKAGE', 'Installation receipt does not match pinned package artifact/path');
    this.paths.assertNoSymlink(receipt.installDirectory);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(receipt.installDirectory); }
    catch { throw new BrowserPackageStoreError('INVALID_PACKAGE', 'Versioned artifact directory is not installed'); }
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new BrowserPackageStoreError('STORAGE_UNSAFE', 'Installed artifact directory is not a safe directory');
    if (receipt.manifestSha256 !== undefined) assertSha256(receipt.manifestSha256);
    return this.mutate(reference, record => ({
      ...this.advance(record, 'installed'), installDirectory: receipt.installDirectory,
      ...(receipt.manifestSha256 ? { manifestSha256: receipt.manifestSha256 } : {}),
    }));
  }

  async markAvailable(reference: InstalledBrowserReference, probeId: string): Promise<BrowserPackageRecord> {
    assertProbeId(probeId);
    return this.mutate(reference, record => ({ ...this.advance(record, 'available'), availabilityProbeId: probeId }));
  }

  async recordCompatibility(reference: InstalledBrowserReference, evidence: BrowserCompatibilityEvidence): Promise<BrowserPackageRecord> {
    assertCompatibilityEvidence(evidence);
    return this.mutate(reference, record => ({ ...this.advance(record, 'compatible'), compatibility: { ...evidence } }));
  }

  async reassessCompatibility(reference: InstalledBrowserReference, probeId: string,
    evidence: BrowserCompatibilityEvidence | null): Promise<BrowserPackageRecord> {
    assertProbeId(probeId);
    if (evidence) assertCompatibilityEvidence(evidence);
    return this.mutate(reference, record => {
      if (!['available', 'compatible'].includes(record.state) || !record.installDirectory || !record.availabilityProbeId)
        throw new BrowserPackageStoreError('INVALID_STATE', 'A package must be available before reassessment');
      const { compatibility: _previous, ...base } = record;
      return {
        ...base, state: evidence ? 'compatible' : 'available',
        availabilityProbeId: probeId, ...(evidence ? { compatibility: { ...evidence } } : {}),
      };
    });
  }

  async markFailed(reference: InstalledBrowserReference, failureCode: string): Promise<BrowserPackageRecord> {
    assertFailureCode(failureCode);
    return this.mutate(reference, record => ({ ...this.advance(record, 'failed'), failureCode }));
  }

  async quarantineVersion(reference: InstalledBrowserReference, failureCode: string): Promise<BrowserPackageRecord> {
    assertFailureCode(failureCode);
    return this.mutate(reference, record => ({ ...this.advance(record, 'quarantined'), failureCode }));
  }

  private async rejectInUse(reference: InstalledBrowserReference): Promise<void> {
    // Protect previous AND target releases while any switch journal remains.
    // An active-pointer check alone cannot preserve rollback after an upgrade.
    const retained = readRollbackProtectedPackages();
    if (retained.some(item => item.providerId === reference.providerId &&
        item.version === reference.version)) {
      throw new BrowserPackageStoreError('PACKAGE_IN_USE', 'Cannot remove a browser release referenced by a switch/rollback journal');
    }
    const active = await this.getActiveReference();
    if (active && active.providerId === reference.providerId && active.version === reference.version)
      throw new BrowserPackageStoreError('PACKAGE_IN_USE', 'Cannot disable or remove the active browser release');
  }

  disableVersion(reference: InstalledBrowserReference): Promise<BrowserPackageRecord> {
    // Take global lock first to serialize against recordActivation. No lock inversion.
    return this.lock.runExclusive('global-active', async () => {
      await this.rejectInUse(reference);
      return this.mutate(reference, record => {
        if (record.state === 'disabled') return record;
        const { compatibility: _compatibility, availabilityProbeId: _probe, ...base } = record;
        return this.advance(base, 'disabled');
      });
    });
  }

  /** Called only after signed disabled-artifact inspection under lifecycle leases. */
  enableVersion(reference: InstalledBrowserReference, expectedRevision: number): Promise<BrowserPackageRecord> {
    return this.lock.runExclusive('global-active', async () => {
      await this.rejectInUse(reference);
      return this.mutate(reference, record => {
        if (record.state !== 'disabled' || record.revision !== expectedRevision ||
            !record.installDirectory || !record.manifestSha256 || record.failureCode)
          throw new BrowserPackageStoreError('INVALID_STATE', 'Disabled artifact changed or requires recovery');
        const { compatibility: _compatibility, availabilityProbeId: _probe, ...base } = record;
        return this.advance(base, 'installed');
      });
    });
  }

  requestRemoval(reference: InstalledBrowserReference): Promise<BrowserPackageRecord> {
    return this.lock.runExclusive('global-active', async () => {
      await this.rejectInUse(reference);
      return this.mutate(reference, record => {
        if (record.state === 'removal-pending') return record;
        const { compatibility: _compatibility, availabilityProbeId: _probe, ...base } = record;
        return this.advance(base, 'removal-pending');
      });
    });
  }

  /**
   * The filesystem delete phase is deliberately separate from requestRemoval.
   * Preserve user authentication profiles; only immutable package binaries and
   * their version record are garbage collected. No active/rollback/lease or
   * independently attested live process may reference the release.
   * An interrupted purge leaves `removal-pending` for explicit reconciliation.
   */
  async finalizeRemoval(reference: InstalledBrowserReference,
    assertNoOwnedProcesses: () => Promise<void>, durableProfileRoot: string): Promise<void> {
    reference = Object.freeze({ ...reference });
    this.verifiedReference(reference);
    if (typeof assertNoOwnedProcesses !== 'function' || !path.isAbsolute(durableProfileRoot) ||
        process.platform !== 'linux' || this.lock.scope !== 'single-host' || process.env.BROWSER_PACKAGE_CLUSTER_MODE === 'true')
      throw new BrowserPackageStoreError('STORAGE_UNSAFE', 'Linux single-host GC requires independent process proof and durable root');
    const operationId = randomUUID();
    const verification = await new LocalBrowserVerificationLeases(this.paths.root).acquire(reference, operationId);
    try {
      const installation = await new LocalBrowserInstallationLeases(this.paths).acquire(
        `${reference.providerId}/${reference.version}`, operationId);
      try {
        await this.lock.runExclusive('global-active', async () => {
          await this.lock.runExclusive(reference.providerId, async () => {
            const artifact = this.paths.artifact(reference.providerId, reference.version);
            const profileRoots = new Set([durableProfileRoot,
              process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT ?? path.resolve('data/browser-v2-profiles'),
              path.resolve('data/browser-v2-profiles')]);
            const check = async () => {
              await this.rejectInUse(reference);
              const record = await this.get(reference.providerId, reference.version);
              if (!record || record.reference.artifactSha256 !== reference.artifactSha256 || record.state !== 'removal-pending')
                throw new BrowserPackageStoreError('INVALID_STATE', 'Package must be removal-pending');
              if (new BrowserInstallJobRepository(this.paths).list().some(job =>
                  job.package.providerId === reference.providerId && job.package.version === reference.version &&
                  (!isTerminalBrowserInstallState(job.state) || job.state === 'recovery-required')))
                throw new BrowserPackageStoreError('PACKAGE_IN_USE', 'Unresolved installation or recovery job');
              for (const root of profileRoots) {
                if (!path.isAbsolute(root)) throw new BrowserPackageStoreError('STORAGE_UNSAFE', 'Invalid profile root');
                const namespace = resolveBrowserProfileNamespace(root, reference);
                const leases = path.join(namespace.root, '.openwa-v2-profile-leases');
                this.paths.assertNoSymlink(leases);
                try {
                  if (fs.readdirSync(leases).length) throw new BrowserPackageStoreError('PACKAGE_IN_USE', 'Unresolved profile leases');
                } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
              }
              return record;
            };
            const before = await check();
            await assertNoOwnedProcesses(); // trusted backend callback, never an HTTP input
            await verification.assertCurrent();
            await installation.assertOwned();
            const after = await check();
            if (after.revision !== before.revision) throw new BrowserPackageStoreError('INVALID_STATE', 'Package changed during removal');
            const metadata = this.paths.record(reference.providerId, reference.version);
            this.paths.assertNoSymlink(metadata);
            const metadataStat = fs.lstatSync(metadata);
            if (!metadataStat.isFile() || metadataStat.nlink !== 1)
              throw new BrowserPackageStoreError('STORAGE_UNSAFE', 'Unsafe removal metadata');
            const exists = assertSafeArtifactRemoval(this.paths, artifact, [...profileRoots,
              process.env.BROWSER_PROFILE_BASE_PATH ?? './data/browser-profiles',
              process.env.BRAVE_PROFILE_PATH ?? './data/brave-profiles',
              process.env.SESSION_DATA_PATH ?? './data/sessions',
              process.env.BAILEYS_AUTH_DIR ?? './data/baileys']);
            if (exists) fs.rmSync(artifact, { recursive: true, force: false });
            // A failed or interrupted deletion retains the removal-pending record.
            // On explicit retry, an already absent tree is accepted after fresh proof.
            if (fs.existsSync(path.dirname(artifact))) syncRemovalDirectory(path.dirname(artifact));
            fs.unlinkSync(metadata);
            try { syncRemovalDirectory(path.dirname(metadata)); } finally { this.notifyCatalog(); }
          });
        });
      } finally { await installation.release(); }
    } finally { await verification.release(); }
  }

  async getActiveReference(): Promise<InstalledBrowserReference | null> {
    const raw = this.readJsonFile(this.paths.activePointer);
    if (raw === null) return null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new BrowserPackageStoreError('CORRUPT_METADATA', 'Invalid active package pointer');
    const pointer = raw as Record<string, unknown>;
    if (Object.keys(pointer).some(key => !['schemaVersion', 'reference', 'switchJournalId', 'activatedAt'].includes(key)) ||
        pointer.schemaVersion !== 2 || typeof pointer.switchJournalId !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(pointer.switchJournalId) ||
        typeof pointer.activatedAt !== 'string' || !Number.isFinite(Date.parse(pointer.activatedAt)))
      throw new BrowserPackageStoreError('CORRUPT_METADATA', 'Corrupt active package pointer');
    const reference = pointer.reference as InstalledBrowserReference;
    try { this.verifiedReference(reference); }
    catch { throw new BrowserPackageStoreError('CORRUPT_METADATA', 'Invalid active reference'); }
    const record = await this.get(reference.providerId, reference.version);
    if (!record || record.reference.artifactSha256 !== reference.artifactSha256)
      throw new BrowserPackageStoreError('CORRUPT_METADATA', 'Active package pointer references missing or changed artifact');
    return record.reference;
  }

  async recordActivation(reference: InstalledBrowserReference, switchJournalId: string,
    expectedPrevious: InstalledBrowserReference | null): Promise<void> {
    this.verifiedReference(reference);
    assertProbeId(switchJournalId);
    await this.lock.runExclusive('global-active', async () => {
      const previous = await this.getActiveReference();
      const matches = previous === null ? expectedPrevious === null :
        !!expectedPrevious && previous.providerId === expectedPrevious.providerId &&
        previous.version === expectedPrevious.version && previous.artifactSha256 === expectedPrevious.artifactSha256;
      if (!matches) throw new BrowserPackageStoreError('INVALID_STATE', 'Active version changed during browser activation');
      const record = await this.get(reference.providerId, reference.version);
      if (!record || record.reference.artifactSha256 !== reference.artifactSha256 || record.state !== 'compatible')
        throw new BrowserPackageStoreError('INVALID_STATE', 'Only a compatible pinned release can be recorded as active');
      const pointer: ActivePointer = {
        schemaVersion: 2, reference: record.reference, switchJournalId,
        activatedAt: new Date().toISOString(),
      };
      this.writeAtomically(this.paths.activePointer, pointer, false);
    });
  }

  async recordDeactivation(switchJournalId: string, expectedPrevious: InstalledBrowserReference): Promise<void> {
    this.verifiedReference(expectedPrevious);
    assertProbeId(switchJournalId);
    await this.lock.runExclusive('global-active', async () => {
      const current = await this.getActiveReference();
      if (!current || current.providerId !== expectedPrevious.providerId ||
          current.version !== expectedPrevious.version ||
          current.artifactSha256 !== expectedPrevious.artifactSha256)
        throw new BrowserPackageStoreError('INVALID_STATE', 'Active release changed before rollback deactivation');
      this.paths.assertNoSymlink(this.paths.activePointer);
      fs.unlinkSync(this.paths.activePointer);
      try {
        const parent = fs.openSync(path.dirname(this.paths.activePointer), 'r');
        try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
      } catch { /* Directory sync unsupported on some hosts. */ }
    });
  }

}
