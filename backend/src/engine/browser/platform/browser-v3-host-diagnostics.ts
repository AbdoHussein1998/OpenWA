import * as fs from 'node:fs';

/** Observation only: a writable root is neither a delegated scope nor proof
 * of containment. No package code is executed and no system files are changed. */
export type CgroupMountStatus = 'read-only' | 'writable' | 'unknown' | 'not-applicable';

export function classifyCgroupMount(mountInfo: string): CgroupMountStatus {
  const matches = mountInfo.split('\n').map(line => line.split(' - ')).filter(parts => {
    if (parts.length !== 2) return false;
    const left = parts[0].split(' '), right = parts[1].split(' ');
    return left[4] === '/sys/fs/cgroup' && right[0] === 'cgroup2' && left.length >= 6 && right.length >= 3;
  });
  // Stacked/ambiguous mounts cannot be diagnosed reliably from this projection.
  if (matches.length !== 1) return 'unknown';
  const [left, right] = matches[0];
  const mount = left.split(' ')[5].split(','), superblock = right.split(' ')[2].split(',');
  if (mount.includes('ro') || superblock.includes('ro')) return 'read-only';
  return mount.includes('rw') && superblock.includes('rw') ? 'writable' : 'unknown';
}

export function browserV3HostDiagnostics() {
  let cgroupMount: CgroupMountStatus = 'not-applicable';
  if (process.platform === 'linux') {
    cgroupMount = 'unknown';
    try {
      if (fs.statfsSync('/sys/fs/cgroup').type === 0x63677270)
        cgroupMount = classifyCgroupMount(fs.readFileSync('/proc/self/mountinfo', 'utf8'));
    } catch { /* Unknown is not positive evidence. */ }
  }
  return Object.freeze({ platform: process.platform, architecture: process.arch,
    cgroupMount, productionLauncherAvailable: false as const,
    protectedCdpRelayAvailable: false as const, proxyEgressCertified: false as const,
    compatibilityProbeAvailable: false as const,
    blockers: Object.freeze([
      'V3_NATIVE_SUPERVISOR_NOT_INTEGRATED', 'V3_PROTECTED_CDP_RELAY_NOT_IMPLEMENTED',
      ...(process.platform === 'linux' && cgroupMount === 'read-only' ? ['V3_CGROUP_V2_MOUNT_READ_ONLY'] : []),
      ...(process.platform === 'linux' && cgroupMount === 'unknown' ? ['V3_CGROUP_V2_MOUNT_UNVERIFIED'] : []),
      ...(process.platform === 'win32' ? ['V3_WINDOWS_JOB_AND_LISTENER_NOT_CERTIFIED'] : []),
    ]),
  });
}
