import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BrowserPackagePaths } from '../package-store/browser-package-paths';
import { assertPackageIdentity, type InstalledBrowserReference } from '../package-store/browser-package-metadata';

export class BrowserVerificationLeaseError extends Error {
  constructor(readonly code: 'VERIFICATION_BUSY' | 'VERIFICATION_LEASE_LOST' | 'VERIFICATION_LEASE_UNSAFE') {
    super(`Browser verification lock failure (${code})`);
  }
}

export interface BrowserVerificationLease {
  assertCurrent(): Promise<void>;
  release(): Promise<void>;
}
export interface BrowserVerificationLeaseProvider {
  acquire(reference: InstalledBrowserReference, runId: string): Promise<BrowserVerificationLease>;
}

/** Single-host, non-stealable verification lease; do not silently recover abandoned locks. */
export class LocalBrowserVerificationLeases implements BrowserVerificationLeaseProvider {
  private readonly paths: BrowserPackagePaths;
  constructor(root?: string) { this.paths = new BrowserPackagePaths(root); }

  async acquire(reference: InstalledBrowserReference, runId: string): Promise<BrowserVerificationLease> {
    assertPackageIdentity(reference.providerId, reference.version);
    if (!/^[0-9a-f]{8}-[0-9a-f-]{27,45}$/.test(runId) || reference.origin !== 'installed-package')
      throw new BrowserVerificationLeaseError('VERIFICATION_LEASE_UNSAFE');
    const parent = path.join(this.paths.root, 'verification-leases', reference.providerId);
    this.paths.ensurePrivateDirectory(parent);
    const directory = path.join(parent, `${reference.version}.lease`);
    this.paths.assertNoSymlink(directory);
    try { fs.mkdirSync(directory, {mode:0o700}); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST')
        throw new BrowserVerificationLeaseError('VERIFICATION_BUSY');
      throw err;
    }
    const token = randomUUID();
    const receipt = path.join(directory, 'owner.json');
    try { fs.writeFileSync(receipt, JSON.stringify({runId, token, pid:process.pid, createdAt:new Date().toISOString()}),
      {mode:0o600, flag:'wx'}); }
    catch (err) { fs.rmdirSync(directory); throw err; }
    const assertCurrent = async (): Promise<void> => {
      this.paths.assertNoSymlink(receipt);
      let raw: unknown;
      try {
        const stat = fs.lstatSync(receipt);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 || stat.size < 2)
          throw new Error('unsafe receipt');
        raw = JSON.parse(fs.readFileSync(receipt,'utf8'));
      } catch { throw new BrowserVerificationLeaseError('VERIFICATION_LEASE_LOST'); }
      const owner = raw as {runId?: string; token?: string};
      if (owner.runId !== runId || owner.token !== token)
        throw new BrowserVerificationLeaseError('VERIFICATION_LEASE_LOST');
    };
    return {
      assertCurrent,
      release: async () => {
        await assertCurrent();
        fs.unlinkSync(receipt);
        fs.rmdirSync(directory);
      },
    };
  }
}
