import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserIsolatedVolumeAllocator } from './browser-isolated-volume-allocator';
import { BrowserInstalledProfileLeaseManager } from './browser-installed-profile-lease';
import { reserveManagedProfilePurge } from './browser-managed-profile-purge';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';

const ref: InstalledBrowserReference = { providerId: 'old-browser', version: '1.0.0', origin: 'installed-package', artifactSha256: 'a'.repeat(64) };

describe('Phase 5 managed profile purge', () => {
  let root: string;
  let prior: string | undefined;
  let allocator: BrowserIsolatedVolumeAllocator;
  let leases: BrowserInstalledProfileLeaseManager;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-purge-'));
    prior = process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT;
    process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT = root;
    allocator = new BrowserIsolatedVolumeAllocator(root);
    leases = new BrowserInstalledProfileLeaseManager(allocator);
  });
  afterEach(() => {
    if (prior === undefined) delete process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT;
    else process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT = prior;
    fs.rmSync(root, { recursive: true, force: true });
  });
  function volume(session: string, reference = ref): string {
    const dir = allocator.allocate(session, reference).storagePath!;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'auth'), 'fixture');
    return dir;
  }
  it('finds historical namespaces even without installed records, fences launches and preserves other sessions', async () => {
    const one = volume('alice');
    const two = volume('alice', { ...ref, version: '2.0.0' });
    const other = volume('bob');
    const purge = reserveManagedProfilePurge('alice');
    try {
      expect(purge.paths).toEqual(expect.arrayContaining([one, two]));
      expect(purge.paths).not.toContain(other);
      await expect(leases.acquire('alice', ref)).rejects.toThrow('V2_PROFILE_LEASE_BUSY_OR_RECOVERY_REQUIRED');
      for (const dir of purge.paths) fs.rmSync(dir, { recursive: true, force: true });
    } finally { purge.release(); }
    expect(fs.existsSync(other)).toBe(true);
    const next = await leases.acquire('alice', ref);
    await next.releaseIfNoLaunch();
  });
  it('blocks deletion if a lease exists even before a profile is created and unwinds prior reservations', async () => {
    const earlier = volume('alice');
    const later = { ...ref, providerId: 'zzz-browser' };
    const lease = await leases.acquire('alice', later);
    try {
      expect(() => reserveManagedProfilePurge('alice')).toThrow('MANAGED_PROFILE_LEASE_BUSY_OR_RECOVERY_REQUIRED');
      expect(fs.existsSync(earlier)).toBe(true);
      const first = await leases.acquire('alice', ref);
      await first.releaseIfNoLaunch();
    } finally { await lease.releaseIfNoLaunch(); }
  });
  it('rejects unsafe paths and unsafe names without deleting credentials', () => {
    expect(() => reserveManagedProfilePurge('../alice')).toThrow('MANAGED_PROFILE_SESSION_INVALID');
    const real = volume('alice');
    if (process.platform !== 'win32') {
      fs.symlinkSync(path.dirname(path.dirname(path.dirname(real))), path.join(root, '.openwa-provider-profiles', 'symlink'));
      expect(() => reserveManagedProfilePurge('alice')).toThrow('MANAGED_PROFILE_NAMESPACE_UNSAFE');
      expect(fs.existsSync(real)).toBe(true);
    }
  });
});
