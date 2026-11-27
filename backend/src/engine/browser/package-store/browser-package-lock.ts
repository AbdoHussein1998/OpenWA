import * as fs from 'fs';
import * as path from 'path';
import { BrowserPackagePaths } from './browser-package-paths';
import { BrowserPackageStoreError } from './browser-package-metadata';

/** Short metadata critical sections, NOT a lease for a long-running binary installer. */
export interface BrowserPackageMetadataLock {
  readonly scope: 'single-host' | 'distributed';
  runExclusive<T>(key: string, action: () => Promise<T>): Promise<T>;
}

/** For future install jobs. A distributed adapter must implement fencing and renewal. */
export interface BrowserInstallationLease {
  readonly fencingToken: string;
  readonly jobId: string;
  renew(): Promise<void>;
  assertOwned(): Promise<void>;
  release(): Promise<void>;
}
export interface BrowserInstallationLeaseProvider {
  readonly scope: 'single-host' | 'distributed';
  acquire(referenceKey: string, jobId: string): Promise<BrowserInstallationLease>;
}

/**
 * Atomic mkdir serializes short metadata writes between processes on ONE HOST.
 * Locks are never stolen automatically: after a crash an operator must inspect
 * the owner/process and explicitly recover. Never use on a multi-node cluster.
 */
export class FilesystemBrowserPackageLock implements BrowserPackageMetadataLock {
  readonly scope = 'single-host' as const;
  constructor(private readonly paths: BrowserPackagePaths) {}

  async runExclusive<T>(key: string, action: () => Promise<T>): Promise<T> {
    if (!/^[a-z][a-z0-9-]{2,63}$/.test(key))
      throw new BrowserPackageStoreError('INVALID_PACKAGE', 'Invalid package metadata lock key');
    this.paths.ensurePrivateDirectory(this.paths.locksRoot);
    const lockPath = path.join(this.paths.locksRoot, `${key}.lock`);
    try {
      fs.mkdirSync(lockPath, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new BrowserPackageStoreError('LOCK_BUSY', 'Browser package metadata lock is held');
      throw error;
    }
    try {
      return await action();
    } finally {
      // No stale-lock override. If cleanup fails, future writes fail closed.
      fs.rmdirSync(lockPath);
    }
  }
}
