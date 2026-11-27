import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { BrowserProfileAllocation } from '../contracts/browser-profile-strategy';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';
import { resolveBrowserProfileNamespace } from '../browser-profile-namespace';
import { BrowserNativeOwnershipError } from './browser-linux-process-inspector';

/** Historical V2 default and explicitly configured V3 root share one path policy. */
export function managedBrowserProfileRoot(explicitRoot = process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT,
  historical = false): string {
  const root = historical ? path.resolve(process.cwd(), 'data', 'browser-v2-profiles')
    : explicitRoot ?? path.resolve(process.cwd(), 'data', 'browser-v2-profiles');
  if (!path.isAbsolute(root) || root.includes('\0')) throw new Error('BROWSER_PROFILE_ROOT_NOT_ABSOLUTE');
  return path.resolve(root);
}

export function managedProfileLeasePath(volumePath: string): string {
  return path.join(path.dirname(path.dirname(volumePath)), '.openwa-v2-profile-leases', path.basename(volumePath));
}

/**
 * Separate persistent profile allocation for independent engines. This is
 * allocation ONLY: the trusted runtime supervisor must acquire the session's
 * profile lease before use and prove process absence before releasing it.
 *
 * No Chromium user-data directory is ever copied/migrated automatically.
 * A different major version gets a different namespace by construction.
 */
export class BrowserIsolatedVolumeAllocator {
  constructor(private readonly baseRoot: string) {}

  allocate(sessionId: string, reference: InstalledBrowserReference): BrowserProfileAllocation {
    if (reference.origin !== 'installed-package' ||
        !/^[a-zA-Z0-9-]{1,50}$/.test(sessionId))
      throw new BrowserNativeOwnershipError('RUNTIME_PROFILE_IDENTITY_INVALID');
    const { root, namespace } = resolveBrowserProfileNamespace(this.baseRoot, reference);
    const fingerprint = createHash('sha256').update(sessionId, 'utf8').digest('hex');
    const profile = path.join(root, 'isolated-volumes', fingerprint);
    // Never enter symlinked ancestors or chmod an existing profile unexpectedly.
    let candidate = profile;
    while (true) {
      try {
        const stat = fs.lstatSync(candidate);
        if (stat.isSymbolicLink() || (candidate !== profile && !stat.isDirectory()))
          throw new BrowserNativeOwnershipError('RUNTIME_PROFILE_PATH_UNSAFE');
        if (candidate === profile && !stat.isDirectory())
          throw new BrowserNativeOwnershipError('RUNTIME_PROFILE_PATH_UNSAFE');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const parent = path.dirname(candidate);
      if (candidate === parent) break;
      candidate = parent;
    }
    // Directory creation is intentionally delayed until after lease acquisition
    // by the orchestrator; `allocate` has no side effects on stored auth.
    return Object.freeze({ sessionId, reference, namespace,
      strategyKind: 'isolated-volume' as const, persistent: true, storagePath: profile });
  }
}
