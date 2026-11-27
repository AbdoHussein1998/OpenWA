import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { managedBrowserProfileRoot, managedProfileLeasePath } from './browser-isolated-volume-allocator';
import { assertSafeManagedProfilePath } from './browser-installed-profile-lease';

function directoryExists(target: string): boolean {
  assertSafeManagedProfilePath(target);
  try { return fs.lstatSync(target).isDirectory(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

function directories(root: string): string[] {
  if (!directoryExists(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true }).map(entry => {
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('MANAGED_PROFILE_NAMESPACE_UNSAFE');
    return entry.name;
  }).sort();
}

/** Reserve existing namespaces, including versions/providers no longer in the
 * registry. Their session paths are keyed by provider + format major + session
 * hash, not by the current active package. Uses the SAME exclusive directory
 * as managed launch. An abandoned reservation blocks launch until recovered;
 * it is never stolen using a PID or an age check.
 *
 * The caller holds the application session lifecycle fence throughout purge.
 * This is a cooperating-local-backend lock, not a distributed purge barrier
 * or proof against unmanaged processes. Unknown historical custom roots must
 * be inventoried before changing the configured root.
 */
export function reserveManagedProfilePurge(sessionId: string): {
  readonly paths: readonly string[]; assertCurrent(volumePath: string): void; release(): void;
} {
  if (!/^[A-Za-z0-9-]{1,50}$/.test(sessionId)) throw new Error('MANAGED_PROFILE_SESSION_INVALID');
  const roots = new Set([managedBrowserProfileRoot(), managedBrowserProfileRoot(undefined, true)]);
  const fingerprint = createHash('sha256').update(sessionId, 'utf8').digest('hex');
  const paths: string[] = [];
  const locks: Array<{ dir: string; marker: string; token: string }> = [];
  let released = false;
  const verify = (lock: { dir: string; marker: string; token: string }) => {
    assertSafeManagedProfilePath(lock.dir);
    assertSafeManagedProfilePath(lock.marker, 'file');
    const stat = fs.lstatSync(lock.marker);
    if (stat.nlink !== 1 || stat.size !== lock.token.length || fs.readFileSync(lock.marker, 'utf8') !== lock.token ||
        fs.readdirSync(lock.dir).join(',') !== 'purge-token') throw new Error('MANAGED_PROFILE_PURGE_LOCK_CHANGED');
  };
  const release = () => {
    if (released) return;
    released = true;
    const failures: unknown[] = [];
    for (const lock of locks.reverse()) {
      try {
        verify(lock);
        fs.unlinkSync(lock.marker);
        fs.rmdirSync(lock.dir);
      } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'MANAGED_PROFILE_PURGE_RELEASE_FAILED');
  };
  try {
    for (const root of roots) {
      const namespaces = path.join(root, '.openwa-provider-profiles');
      for (const provider of directories(namespaces)) {
        if (!/^[a-z][a-z0-9-]{2,39}$/.test(provider)) throw new Error('MANAGED_PROFILE_NAMESPACE_UNSAFE');
        const providerRoot = path.join(namespaces, provider);
        for (const format of directories(providerRoot)) {
          if (!/^format-(0|[1-9][0-9]*)$/.test(format)) throw new Error('MANAGED_PROFILE_NAMESPACE_UNSAFE');
          const volume = path.join(providerRoot, format, 'isolated-volumes', fingerprint);
          const lockDir = managedProfileLeasePath(volume);
          // Include an orphan lease even if its profile has not been created.
          const hasVolume = directoryExists(volume);
          const hasLock = directoryExists(lockDir);
          if (hasLock) throw new Error('MANAGED_PROFILE_LEASE_BUSY_OR_RECOVERY_REQUIRED');
          // Reserve all existing formats (including absent volumes) to fence a
          // cooperating launch in a previously known namespace during purge.
          const lockRoot = path.dirname(lockDir);
          assertSafeManagedProfilePath(lockRoot);
          fs.mkdirSync(lockRoot, { recursive: true, mode: 0o700 });
          assertSafeManagedProfilePath(lockRoot);
          try { fs.mkdirSync(lockDir, { mode: 0o700 }); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('MANAGED_PROFILE_LEASE_BUSY_OR_RECOVERY_REQUIRED');
            throw error;
          }
          const token = randomUUID();
          const marker = path.join(lockDir, 'purge-token');
          // If creation fails, retain the uncertain lock rather than unpin it.
          fs.writeFileSync(marker, token, { flag: 'wx', mode: 0o600 });
          locks.push({ dir: lockDir, marker, token });
          assertSafeManagedProfilePath(volume);
          if (hasVolume || directoryExists(volume)) paths.push(volume);
        }
      }
    }
    return Object.freeze({ paths: Object.freeze(paths), release,
      assertCurrent(volumePath: string) {
        const lock = locks.find(candidate => candidate.dir === managedProfileLeasePath(volumePath));
        if (released || !paths.includes(volumePath) || !lock) throw new Error('MANAGED_PROFILE_PURGE_NOT_RESERVED');
        verify(lock);
        assertSafeManagedProfilePath(volumePath);
      },
    });
  } catch (error) {
    try { release(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'MANAGED_PROFILE_PURGE_RESERVATION_FAILED'); }
    throw error;
  }
}
