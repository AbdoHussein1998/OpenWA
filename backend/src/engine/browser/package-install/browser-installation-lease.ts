import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BrowserPackagePaths } from '../package-store/browser-package-paths';
import type { BrowserInstallationLease, BrowserInstallationLeaseProvider } from '../package-store/browser-package-lock';
import { BrowserPackageInstallError } from './browser-package-v2.schema';

/** Single-host exclusive installation lease. Never steal a stale lease automatically. */
export class LocalBrowserInstallationLeases implements BrowserInstallationLeaseProvider {
  readonly scope = 'single-host' as const;
  constructor(private readonly paths: BrowserPackagePaths) {}

  async acquire(referenceKey: string, jobId: string): Promise<BrowserInstallationLease> {
    if (!/^[a-z][a-z0-9-]{2,39}\/[^/]{1,80}$/.test(referenceKey) || !/^[a-f0-9-]{36}$/.test(jobId))
      throw new BrowserPackageInstallError('LEASE_ID_INVALID');
    this.paths.ensurePrivateDirectory(path.join(this.paths.root, 'installation-leases'));
    const directory = path.join(this.paths.root, 'installation-leases', `${referenceKey.replace('/', '__')}.lease`);
    this.paths.assertNoSymlink(directory);
    try { fs.mkdirSync(directory, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new BrowserPackageInstallError('INSTALLATION_LEASE_BUSY');
      throw error;
    }
    const fencingToken = randomUUID();
    const receipt = path.join(directory, 'owner.json');
    try { fs.writeFileSync(receipt, JSON.stringify({ jobId, fencingToken, pid: process.pid, heartbeat: Date.now() }), { mode: 0o600, flag: 'wx' }); }
    catch (error) { fs.rmdirSync(directory); throw error; }
    const assertOwned = async (): Promise<void> => {
      this.paths.assertNoSymlink(receipt);
      let owner: { jobId?: string; fencingToken?: string };
      try {
        if (fs.lstatSync(receipt).size > 1024) throw new Error('oversized owner');
        owner = JSON.parse(fs.readFileSync(receipt, 'utf8')) as { jobId?: string; fencingToken?: string };
      } catch { throw new BrowserPackageInstallError('INSTALLATION_LEASE_LOST'); }
      if (owner.jobId !== jobId || owner.fencingToken !== fencingToken)
        throw new BrowserPackageInstallError('INSTALLATION_LEASE_LOST');
    };
    return {
      fencingToken, jobId, assertOwned,
      renew: async () => {
        await assertOwned();
        // Updating the receipt is advisory. Ownership is guaranteed by the no-steal lease directory.
        const stamp = path.join(directory, 'heartbeat');
        fs.writeFileSync(stamp, `${Date.now()}\n`, { mode: 0o600 });
      },
      release: async () => {
        await assertOwned();
        try { fs.unlinkSync(path.join(directory, 'heartbeat')); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        fs.unlinkSync(receipt);
        fs.rmdirSync(directory);
      },
    };
  }
}
