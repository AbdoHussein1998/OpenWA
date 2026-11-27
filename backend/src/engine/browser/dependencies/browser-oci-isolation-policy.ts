import { BrowserDependencyError } from './browser-dependency-contracts';

/** A declarative OCI policy contract for I3's future daemon adapter. Nothing here executes or pulls an image. */
export interface BrowserOciPolicy {
  readonly image: string;
  readonly args: readonly string[];
  readonly network: 'none';
  readonly runnableInI2: false;
}

export function createRestrictedOciPolicy(image: string, limits: {
  readonly memoryMb?: number;
  readonly cpuUnits?: number;
  readonly pidLimit?: number;
  readonly uid?: number;
} = {}): BrowserOciPolicy {
  if (typeof image !== 'string' || !/^[a-z0-9][a-z0-9._:/-]{1,240}@sha256:[0-9a-f]{64}$/.test(image) ||
      image.includes('..') || image.includes('//')) throw new BrowserDependencyError('OCI_IMAGE_UNPINNED');
  const mem = limits.memoryMb ?? 768, cpu = limits.cpuUnits ?? 1, pids = limits.pidLimit ?? 96, uid = limits.uid ?? 65532;
  if (!Number.isInteger(mem) || mem < 128 || mem > 4096 ||
      !Number.isInteger(cpu) || cpu < 1 || cpu > 4 || !Number.isInteger(pids) || pids < 16 || pids > 256 ||
      !Number.isInteger(uid) || uid < 10000 || uid > 65534)
    throw new BrowserDependencyError('OCI_LIMITS_UNSAFE');
  return Object.freeze({
    image, network: 'none' as const, runnableInI2: false as const,
    args: Object.freeze(['--read-only', '--network=none', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--pids-limit', String(pids), '--memory', `${mem}m`, '--cpus', String(cpu), '--user', `${uid}:${uid}`,
      '--init', '--ipc=none', '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=64m']),
  });
}
