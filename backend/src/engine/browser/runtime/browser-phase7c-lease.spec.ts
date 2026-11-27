import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BrowserInstalledProfileLeaseManager } from './browser-installed-profile-lease';
import { BrowserIsolatedVolumeAllocator } from './browser-isolated-volume-allocator';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';
const ref: InstalledBrowserReference = { origin: 'installed-package', providerId: 'fixture', version: '1.0.0', artifactSha256: 'a'.repeat(64) };
async function fixture(run: (manager: BrowserInstalledProfileLeaseManager) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phase7c-lease-'));
  try { await run(new BrowserInstalledProfileLeaseManager(new BrowserIsolatedVolumeAllocator(root))); }
  finally { fs.rmSync(root, {recursive:true,force:true}); }
}
describe('Phase 7C durable launch boundary', () => {
  it('retains a changed attempt marker after asynchronous stop verification', () => fixture(async manager => {
    const lease = await manager.acquire('one', ref);
    await lease.markLaunchStarting();
    const file = path.join(lease.leasePath, 'launch.json');
    await assert.rejects(lease.releaseAfterVerifiedStop(async () => {
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({...record, attemptId: randomUUID()}));
    }), /V2_PROFILE_LAUNCH_MARKER_CHANGED/);
    assert.ok(fs.existsSync(file));
    await assert.rejects(manager.acquire('one', ref), /V2_PROFILE_LEASE_BUSY_OR_RECOVERY_REQUIRED/);
  }));
  it('rejects corrupt or foreign launch markers without invoking a verifier', () => fixture(async manager => {
    const lease = await manager.acquire('one', ref);
    await lease.markLaunchStarting();
    const file = path.join(lease.leasePath, 'launch.json');
    fs.writeFileSync(file, '{"ownerToken":"foreign"}');
    let called = false;
    await assert.rejects(lease.releaseAfterVerifiedStop(async () => { called = true; }), /V2_PROFILE_LAUNCH_MARKER_UNSAFE/);
    assert.equal(called, false);
    assert.ok(fs.existsSync(file));
  }));
  it('pins provider identity independently of a mutable caller reference', () => fixture(async manager => {
    const mutable = {...ref};
    const lease = await manager.acquire('one', mutable);
    mutable.version = '2.0.0';
    await lease.markLaunchStarting();
    await lease.releaseAfterVerifiedStop(async () => undefined);
    assert.equal(fs.existsSync(lease.leasePath), false);
  }));
  it('does not let no-launch cleanup clear a live attempt and permits verified retry', () => fixture(async manager => {
    const lease = await manager.acquire('one', ref);
    await lease.markLaunchStarting();
    await assert.rejects(lease.releaseIfNoLaunch(), /V2_PROFILE_LAUNCH_OUTCOME_UNVERIFIED/);
    await lease.confirmAttemptStopped(async () => undefined);
    await lease.markLaunchStarting();
    await lease.releaseAfterVerifiedStop(async () => undefined);
    assert.equal(fs.existsSync(lease.leasePath), false);
  }));
});
