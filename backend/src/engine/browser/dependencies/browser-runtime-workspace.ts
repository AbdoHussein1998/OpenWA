import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';
import { validateReservation } from '../package-store/browser-package-metadata';
import { BrowserPackagePaths } from '../package-store/browser-package-paths';
import { BrowserDependencyError } from './browser-dependency-contracts';

/**
 * I2 allocates *scratch only*. Durable WhatsApp auth/profile ownership remains
 * with P3's BrowserProfileStrategy/lease. No plugin may pick a host directory.
 */
export class BrowserRuntimeWorkspace {
  private readonly paths: BrowserPackagePaths;
  constructor(root?: string) { this.paths = new BrowserPackagePaths(root); }

  async provision(
    reference: InstalledBrowserReference,
    sessionId: string,
    assertProfileLeaseOwned: () => Promise<void>,
  ): Promise<{ readonly scratchPath: string; readonly ownerToken: string;
    releaseAfterVerifiedStop: (verifyStopped: () => Promise<boolean>) => Promise<void> }> {
    validateReservation({ providerId: reference.providerId, version: reference.version,
      artifactSha256: reference.artifactSha256, runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' });
    if (reference.origin !== 'installed-package' || !/^[a-zA-Z0-9_:.@-]{1,180}$/.test(sessionId))
      throw new BrowserDependencyError('RUNTIME_SESSION_INVALID');
    await assertProfileLeaseOwned();
    const fingerprint = createHash('sha256').update(sessionId, 'utf8').digest('hex');
    const base = path.join(this.paths.root, 'runtime-scratch', fingerprint,
      reference.providerId, reference.version);
    this.paths.ensurePrivateDirectory(base);
    const ownerToken = randomUUID();
    const scratchPath = path.join(base, ownerToken);
    this.paths.assertNoSymlink(scratchPath);
    fs.mkdirSync(scratchPath, { mode: 0o700 });
    let released = false;
    return {
      scratchPath, ownerToken,
      releaseAfterVerifiedStop: async verifyStopped => {
        if (released) return;
        await assertProfileLeaseOwned();
        if (!await verifyStopped()) throw new BrowserDependencyError('RUNTIME_STOP_NOT_VERIFIED');
        this.paths.assertNoSymlink(scratchPath);
        const stat = fs.lstatSync(scratchPath);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new BrowserDependencyError('RUNTIME_SCRATCH_UNSAFE');
        // Plugins may have written arbitrary content; refuse symlink-containing trees before cleanup.
        const examine = (dir: string, depth: number): void => {
          if (depth > 12) throw new BrowserDependencyError('RUNTIME_SCRATCH_UNSAFE');
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.isSymbolicLink()) throw new BrowserDependencyError('RUNTIME_SCRATCH_UNSAFE');
            if (entry.isDirectory()) examine(path.join(dir, entry.name), depth + 1);
            else if (!entry.isFile()) throw new BrowserDependencyError('RUNTIME_SCRATCH_UNSAFE');
          }
        };
        examine(scratchPath, 0);
        fs.rmSync(scratchPath, { recursive: true });
        released = true;
      },
    };
  }
}
