import * as fs from 'fs/promises';
import * as path from 'path';
import type { createLogger } from '../../common/services/logger.service';
import { BrowserProfileManager } from './browser-profile.manager';
import type { BrowserProviderRegistry } from './browser.manager';
import { resolveBrowserProfileNamespace } from './browser-profile-namespace';
import type {
  BrowserProfileAllocation, BrowserProfileCheckpoint, BrowserProfileLease,
  BrowserProfileStrategy, BrowserPackageReference,
} from './contracts';
import { BrowserPlatformError } from './contracts/browser-runtime-error';

/**
 * Chromium-only filesystem policy. OWNERSHIP stays inside BrowserProfileManager
 * (same owner.json, recovery claim, process enumeration, generation fencing).
 * No independent-engine profile ever flows through this adapter.
 *
 * P3 deliberately does not implement a copy/checkpoint engine. Phase 5's
 * existing switch migration is unchanged; P7 must install a verified snapshot
 * implementation before invoking this contract for cross-provider migration.
 */
export class ChromiumUserDataProfileStrategy implements BrowserProfileStrategy {
  readonly kind = 'chromium-user-data-dir' as const;
  readonly checkpointPolicy = 'snapshot-required' as const;
  private readonly baseRoot: string;

  constructor(
    private readonly legacyManager: BrowserProfileManager,
    private readonly registry: BrowserProviderRegistry = legacyManager.getBrowserRegistry(),
  ) {
    this.baseRoot = legacyManager.getProfileRoot();
  }

  async allocate(sessionId: string, reference: BrowserPackageReference): Promise<BrowserProfileAllocation> {
    const { root, namespace } = resolveBrowserProfileNamespace(this.baseRoot, reference);
    const manager = this.managerForRoot(root);
    const storagePath = manager.getProfilePath(sessionId); // validates session name
    return Object.freeze({
      sessionId, reference: Object.freeze({ ...reference }),
      namespace, strategyKind: this.kind, storagePath, persistent: true,
    });
  }

  async preflight(profile: BrowserProfileAllocation): Promise<void> {
    const manager = this.managerFor(profile);
    // Do not follow a symlink at a plugin-controlled storage root or profile.
    // A provider-supplied path is never authoritative; see managerFor().
    await assertNotSymlink(manager.getProfileRoot());
    await assertNotSymlink(manager.getProfilePath(profile.sessionId));
    if (profile.reference.origin === 'installed-package') {
      await assertNotSymlink(path.join(this.baseRoot, '.openwa-provider-profiles'));
      await assertNotSymlink(path.dirname(manager.getProfileRoot()));
    }
  }

  async acquireExclusiveLease(profile: BrowserProfileAllocation): Promise<BrowserProfileLease> {
    await this.preflight(profile);
    const manager = this.managerFor(profile);
    await manager.ensureProfile(profile.sessionId);
    const release = await manager.acquireProfileLease(profile.sessionId);
    return {
      sessionId: profile.sessionId,
      ownerToken: release.ownerToken,
      releaseAfterVerifiedStop: () => release(),
    };
  }

  /**
   * Explicit fail-closed copy boundary: no generic filesystem copy of live
   * authentication stores, no fabricated compatibility evidence, no overwrite
   * of a potentially existing destination (even if it looks empty).
   */
  async checkpoint(profile: BrowserProfileAllocation): Promise<BrowserProfileCheckpoint> {
    await this.preflight(profile);
    throw new BrowserPlatformError('PROFILE_STRATEGY_UNSUPPORTED', profile.reference.providerId);
  }

  async restore(checkpoint: BrowserProfileCheckpoint, destination: BrowserProfileAllocation): Promise<void> {
    await this.preflight(destination);
    if (checkpoint.profile.sessionId !== destination.sessionId ||
        checkpoint.profile.strategyKind !== this.kind) {
      throw new BrowserPlatformError('PROFILE_STRATEGY_UNSUPPORTED', destination.reference.providerId);
    }
    throw new BrowserPlatformError('PROFILE_STRATEGY_UNSUPPORTED', destination.reference.providerId);
  }

  /**
   * Chromium-only prelaunch hook. The caller MUST already hold the matching
   * lease; cleanup verifies both the local generation and process idleness.
   * Kept separate from BrowserProfileStrategy so CDP/ephemeral profiles cannot
   * accidentally inherit Chromium's Singleton* file deletion.
   */
  async prepareExistingChromiumLaunch(
    sessionId: string,
    ownerToken: string,
    logger: ReturnType<typeof createLogger>,
  ): Promise<void> {
    await this.legacyManager.assertProfileLeaseOwned(sessionId, ownerToken);
    await this.legacyManager.assertNoConflictingBrowserProcesses(sessionId, logger);
    await this.legacyManager.removeStaleSingletonFiles(sessionId, logger);
  }

  private managerFor(profile: BrowserProfileAllocation): BrowserProfileManager {
    if (profile.strategyKind !== this.kind || !profile.persistent) {
      throw new BrowserPlatformError('PROFILE_STRATEGY_UNSUPPORTED', profile.reference.providerId);
    }
    const { root, namespace } = resolveBrowserProfileNamespace(this.baseRoot, profile.reference);
    const manager = this.managerForRoot(root);
    const expectedPath = manager.getProfilePath(profile.sessionId);
    if (profile.storagePath !== expectedPath || profile.namespace !== namespace) {
      throw new BrowserPlatformError('PROFILE_STRATEGY_UNSUPPORTED', profile.reference.providerId);
    }
    return manager;
  }

  private managerForRoot(root: string): BrowserProfileManager {
    return root === this.baseRoot
      ? this.legacyManager
      : new BrowserProfileManager(root, [], this.registry);
  }
}

async function assertNotSymlink(candidate: string): Promise<void> {
  try {
    const info = await fs.lstat(candidate);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new BrowserPlatformError('PROFILE_STRATEGY_UNSUPPORTED');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
