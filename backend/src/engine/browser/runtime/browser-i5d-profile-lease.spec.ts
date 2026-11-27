import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserInstalledProfileLeaseManager } from './browser-installed-profile-lease';
import { BrowserIsolatedVolumeAllocator } from './browser-isolated-volume-allocator';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';

const REF: InstalledBrowserReference = {
  providerId: 'obscura', version: '0.2.7', origin: 'installed-package', artifactSha256: 'a'.repeat(64),
};

describe('I5d durable installed-browser profile lease', () => {
  let root: string;
  let manager: BrowserInstalledProfileLeaseManager;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'openwa-i5d-lease-'));
    manager = new BrowserInstalledProfileLeaseManager(new BrowserIsolatedVolumeAllocator(root));
  });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

  it('acquires a distinct immutable provider/major/session namespace without modifying auth storage', async () => {
    const first = await manager.acquire('session-one', REF);
    const second = await manager.acquire('session-two', REF);
    const newer = await manager.acquire('session-one', { ...REF, version: '1.0.0' });
    expect(first.profilePath).not.toBe(second.profilePath);
    expect(first.profilePath).not.toBe(newer.profilePath);
    await expect(fs.stat(first.profilePath)).rejects.toThrow();
    await first.releaseAfterVerifiedStop(async () => undefined);
    await second.releaseAfterVerifiedStop(async () => undefined);
    await newer.releaseAfterVerifiedStop(async () => undefined);
  });

  it('refuses competing owners and retains a launch marker until verified process exit', async () => {
    const lease = await manager.acquire('sess-1', REF);
    await expect(manager.acquire('sess-1', REF)).rejects.toThrow('V2_PROFILE_LEASE_BUSY_OR_RECOVERY_REQUIRED');
    await lease.markLaunchStarting();
    await expect(lease.markLaunchStarting()).rejects.toThrow('V2_PROFILE_PREVIOUS_LAUNCH_UNVERIFIED');
    await expect(lease.releaseAfterVerifiedStop(async () => { throw new Error('PID inventory unavailable'); }))
      .rejects.toThrow('PID inventory unavailable');
    await expect(manager.acquire('sess-1', REF)).rejects.toThrow('V2_PROFILE_LEASE_BUSY_OR_RECOVERY_REQUIRED');
    await lease.assertCurrent();
    await lease.releaseAfterVerifiedStop(async () => undefined);
    await expect(lease.assertCurrent()).rejects.toThrow('V2_PROFILE_LEASE_RELEASED');
    const reacquired = await manager.acquire('sess-1', REF);
    await reacquired.releaseAfterVerifiedStop(async () => undefined);
  });

  it('retains its lease after a simulated backend crash; never recovers by PID', async () => {
    const lease = await manager.acquire('sess-crash', REF);
    await lease.markLaunchStarting();
    const otherProcess = new BrowserInstalledProfileLeaseManager(new BrowserIsolatedVolumeAllocator(root));
    await expect(otherProcess.acquire('sess-crash', REF))
      .rejects.toThrow('V2_PROFILE_LEASE_BUSY_OR_RECOVERY_REQUIRED');
  });

  it('rejects changed owner metadata, including symlinks', async () => {
    const lease = await manager.acquire('sess-owner', REF);
    const owner = path.join(lease.leasePath, 'owner.json');
    const json = JSON.parse(await fs.readFile(owner, 'utf8'));
    json.ownerToken = '00000000-0000-0000-0000-000000000000';
    await fs.writeFile(owner, JSON.stringify(json));
    await expect(lease.assertCurrent()).rejects.toThrow('V2_PROFILE_LEASE_OWNER_CHANGED');
    await fs.unlink(owner);
    const victim = path.join(root, 'other.json');
    await fs.writeFile(victim, JSON.stringify(json));
    await fs.symlink(victim, owner);
    await expect(lease.assertCurrent()).rejects.toThrow('V2_PROFILE_PATH_UNSAFE');
  });

  it('refuses symlinked profile ancestors before taking ownership', async () => {
    const target = path.join(root, 'target');
    await fs.mkdir(target);
    const link = path.join(root, 'linked');
    await fs.symlink(target, link, 'dir');
    const unsafe = new BrowserInstalledProfileLeaseManager(new BrowserIsolatedVolumeAllocator(link));
    await expect(unsafe.acquire('sess-link', REF)).rejects.toThrow();
  });

  it('permits a verified-stop retry without releasing the profile lease between attempts', async () => {
    const lease = await manager.acquire('sess-retry', REF);
    await lease.markLaunchStarting();
    await lease.confirmAttemptStopped(async () => undefined);
    await lease.assertCurrent();
    await lease.markLaunchStarting();
    await lease.releaseAfterVerifiedStop(async () => undefined);
  });
});
