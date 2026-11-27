import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BrowserPackagePaths } from '../package-store/browser-package-paths';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';
import type { BrowserPackageStore } from '../package-store/browser-package-store';
import { LocalBrowserInstallationLeases } from '../package-install/browser-installation-lease';
import type { BrowserInstallationLeaseProvider } from '../package-store/browser-package-lock';
import { readRollbackProtectedPackages } from '../package-store/browser-package-switch-retention';
import { BrowserDependencyError } from './browser-dependency-contracts';

/** Bounded disk accounting. Never follows links and never scans outside the private package root. */
export class BrowserPackageStorageMaintenance {
  private readonly paths: BrowserPackagePaths;
  private readonly leases: BrowserInstallationLeaseProvider;
  constructor(private readonly store: BrowserPackageStore, options: {
    root?: string;
    leases?: BrowserInstallationLeaseProvider;
    rollbackPins?: () => readonly InstalledBrowserReference[];
  } = {}) {
    this.paths = new BrowserPackagePaths(options.root);
    this.leases = options.leases ?? new LocalBrowserInstallationLeases(this.paths);
    this.rollbackPins = options.rollbackPins ?? (() => readRollbackProtectedPackages());
  }
  private readonly rollbackPins: () => readonly InstalledBrowserReference[];

  private usage(directory: string, state: { files: number; bytes: number }, depth = 0): void {
    if (depth > 20 || state.files > 30000) throw new BrowserDependencyError('ARTIFACT_USAGE_LIMIT');
    this.paths.assertNoSymlink(directory);
    let entries: string[];
    try { entries = fs.readdirSync(directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    if (entries.length > 30000) throw new BrowserDependencyError('ARTIFACT_USAGE_LIMIT');
    for (const name of entries) {
      const file = path.join(directory, name);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile()) || (stat.isFile() && stat.nlink !== 1)) throw new BrowserDependencyError('ARTIFACT_UNSAFE_NODE');
      if (stat.isDirectory()) this.usage(file, state, depth + 1);
      else { state.files++; state.bytes += stat.size; }
      if (state.bytes > Number.MAX_SAFE_INTEGER) throw new BrowserDependencyError('ARTIFACT_USAGE_LIMIT');
    }
  }

  estimateUsage(): { readonly installedAndStagedBytes: number; readonly fileCount: number } {
    const state = { files: 0, bytes: 0 };
    this.usage(this.paths.artifactsRoot, state);
    this.usage(this.paths.stagingRoot, state);
    return { installedAndStagedBytes: state.bytes, fileCount: state.files };
  }

  /** This is a budget check, not a concurrency-safe reservation. Commit quota needs a global lease. */
  assertWithinQuota(additionalBytes: number, quotaBytes: number): void {
    if (!Number.isSafeInteger(additionalBytes) || additionalBytes < 0 ||
        !Number.isSafeInteger(quotaBytes) || quotaBytes < 0)
      throw new BrowserDependencyError('QUOTA_INVALID');
    const uploads = { files: 0, bytes: 0 };
    this.usage(path.join(this.paths.root, 'job-uploads'), uploads);
    if (this.estimateUsage().installedAndStagedBytes + uploads.bytes + additionalBytes > quotaBytes)
      throw new BrowserDependencyError('PACKAGE_QUOTA_EXCEEDED');
  }

  /**
   * Only explicit cleanup of a FAILED version's orphan staging tree.
   * Take the *same* install lease as I1; never steal an interrupted lease.
   * Installed artifacts, profiles and rollback-pinned versions are never deleted here.
   */
  async removeFailedStaging(reference: InstalledBrowserReference, olderThanMs = 24 * 60 * 60 * 1000, assertLifecycleSafe?: () => Promise<void>): Promise<boolean> {
    if (!Number.isSafeInteger(olderThanMs) || olderThanMs < 0)
      throw new BrowserDependencyError('CLEANUP_AGE_INVALID');
    const lease = await this.leases.acquire(`${reference.providerId}/${reference.version}`, randomUUID());
    try {
      await lease.assertOwned();
      await assertLifecycleSafe?.();
      const record = await this.store.get(reference.providerId, reference.version);
      if (!record || record.reference.artifactSha256 !== reference.artifactSha256 ||
          !['failed', 'quarantined', 'disabled', 'removal-pending'].includes(record.state))
        throw new BrowserDependencyError('CLEANUP_PACKAGE_PROTECTED');
      const active = await this.store.getActiveReference();
      if (active && active.providerId === reference.providerId && active.version === reference.version)
        throw new BrowserDependencyError('CLEANUP_PACKAGE_PROTECTED');
      if (this.rollbackPins().some(pin => pin.providerId === reference.providerId && pin.version === reference.version))
        throw new BrowserDependencyError('CLEANUP_PACKAGE_PROTECTED');
      const stage = this.paths.stage(reference.providerId, reference.version);
      this.paths.assertNoSymlink(stage);
      let stat: fs.Stats;
      try { stat = fs.lstatSync(stage); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
      if (!stat.isDirectory() || Date.now() - stat.mtimeMs < olderThanMs)
        throw new BrowserDependencyError('CLEANUP_PACKAGE_PROTECTED');
      // Fail closed on special files, hardlinks and symlinks; no paths outside the stage are followed.
      this.usage(stage, { files: 0, bytes: 0 });
      await lease.assertOwned();
      await assertLifecycleSafe?.();
      const latest = await this.store.get(reference.providerId, reference.version);
      const current = await this.store.getActiveReference();
      if (!latest || latest.revision !== record.revision || latest.reference.artifactSha256 !== reference.artifactSha256 ||
          (current?.providerId === reference.providerId && current.version === reference.version) ||
          this.rollbackPins().some(pin => pin.providerId === reference.providerId && pin.version === reference.version))
        throw new BrowserDependencyError('CLEANUP_PACKAGE_PROTECTED');
      fs.rmSync(stage, { recursive: true });
      return true;
    } finally { await lease.release(); }
  }
}
