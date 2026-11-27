import * as assert from 'node:assert/strict';
import { browserV3HostDiagnostics, classifyCgroupMount } from './browser-v3-host-diagnostics';

describe('V3 native host diagnostics (not attestation)', () => {
  const line = (mount: string, superblock: string, type = 'cgroup2') =>
    `29 23 0:26 / /sys/fs/cgroup ${mount},nosuid - ${type} cgroup ${superblock}`;
  it('recognizes read-only mount or superblock independently', () => {
    assert.equal(classifyCgroupMount(line('ro', 'rw')), 'read-only');
    assert.equal(classifyCgroupMount(line('rw', 'ro')), 'read-only');
    assert.equal(classifyCgroupMount(line('rw', 'rw')), 'writable');
  });
  it('does not infer writable cgroup v2 from ambiguous, missing or malformed evidence', () => {
    assert.equal(classifyCgroupMount(''), 'unknown');
    assert.equal(classifyCgroupMount(line('rw', 'rw', 'cgroup')), 'unknown');
    assert.equal(classifyCgroupMount(line('rw', 'rw') + '\n' + line('ro', 'rw')), 'unknown');
    assert.equal(classifyCgroupMount(line('?', 'rw')), 'unknown');
  });
  it('returns negative capability even on a writable host without a production launcher', () => {
    const report = browserV3HostDiagnostics();
    assert.equal(report.productionLauncherAvailable, false);
    assert.equal(report.protectedCdpRelayAvailable, false);
    assert.equal(report.compatibilityProbeAvailable, false);
    assert.equal(report.proxyEgressCertified, false);
    assert.ok(report.blockers.includes('V3_NATIVE_SUPERVISOR_NOT_INTEGRATED'));
    if (report.platform === 'linux' && report.cgroupMount === 'read-only')
      assert.ok(report.blockers.includes('V3_CGROUP_V2_MOUNT_READ_ONLY'));
    if (report.platform === 'linux' && report.cgroupMount === 'unknown')
      assert.ok(report.blockers.includes('V3_CGROUP_V2_MOUNT_UNVERIFIED'));
    if (report.cgroupMount === 'writable')
      assert.ok(!report.blockers.includes('V3_CGROUP_V2_MOUNT_READ_ONLY'));
    assert.ok(!JSON.stringify(report).includes('/sys/'));
  });
});
