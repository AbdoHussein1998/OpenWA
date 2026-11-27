import * as fs from 'fs/promises';
import * as path from 'path';
import type { createLogger } from '../../common/services/logger.service';

/**
 * Only Chromium's user-data-directory format uses these Singleton* entries.
 * Do not call this for managed CDP, Obscura/isolated volumes, or ephemeral stores.
 *
 * A lease alone is insufficient to delete these files: the process checks are
 * intentionally separate and both MUST complete successfully before unlink.
 * This extracts the existing manager behavior without changing error handling,
 * warning actions, or swallowing errors from process inspection.
 */
export async function cleanupChromiumSingletonFiles(
  sessionId: string,
  logger: ReturnType<typeof createLogger>,
  findSessionMarkedBrowserPids: () => Promise<number[]>,
  assertNoProcessUsesProfile: () => Promise<void>,
  profilePath: string,
): Promise<void> {
  let livePids: number[];
  try {
    livePids = await findSessionMarkedBrowserPids();
  } catch (error) {
    logger.warn('Unable to verify browser profile ownership; refusing to remove Singleton files', {
      sessionId,
      platform: process.platform,
      action: 'brave_singleton_verification_failed',
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }

  if (livePids.length > 0) {
    const error = new Error(
      `Refusing to remove browser Singleton files while session '${sessionId}' ` +
      `is still owned by PID(s): ${livePids.join(', ')}`,
    );
    logger.warn('Refusing to remove browser Singleton files while a matching process is alive', {
      sessionId, action: 'brave_singleton_live_owner', pids: livePids,
    });
    throw error;
  }

  // Unmarked browsers may still use the directory; never skip this check.
  await assertNoProcessUsesProfile();

  for (const file of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try {
      await fs.unlink(path.join(profilePath, file));
      logger.log(`Removed stale ${file} from browser profile`, {
        sessionId, action: 'brave_singleton_removed', file,
      });
    } catch (error) {
      const nodeError = error as NodeJS.ErrnoException;
      if (nodeError.code !== 'ENOENT') {
        logger.warn(`Failed to remove stale ${file}`, {
          sessionId, action: 'brave_singleton_remove_failed', file,
          error: nodeError.message,
        });
      }
    }
  }
}
