import * as path from 'node:path';
import { parseBrowserSwitchProviderPin } from '../compatibility/browser-switch-provider-pin';
import { readSafeBrowserSwitchJournalJson } from '../browser-switch-journal-file';
import { readV2JournalProtectedPackages, v2SwitchJournalPath } from '../compatibility/browser-v2-switch-journal';
import { BrowserPackageStoreError, type InstalledBrowserReference } from './browser-package-metadata';

/**
 * Recovery journal is the source of truth for rollback retention until a
 * transactionally linked package/runtime switch is implemented. Deletion
 * fails closed on an invalid or unreadable journal; this never authorizes
 * process termination or a browser launch.
 */
export function readRollbackProtectedPackages(journalPath = path.resolve(process.cwd(), 'data', '.browser-switch.json')):
  readonly InstalledBrowserReference[] {
  try {
    // V2 uses an independent journal; both journals participate in deletion guards.
    // A corrupt V2 record must block deletion even when the V1 journal is absent.
    const v2 = readV2JournalProtectedPackages(v2SwitchJournalPath(path.dirname(journalPath)));
    const raw = readSafeBrowserSwitchJournalJson(journalPath);
    if (raw === null) return Object.freeze(v2);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid browser switch journal');
    const entry = raw as Record<string, unknown>;
    if (!['prepared', 'restarting', 'verified', 'rollback-prepared', 'rollback-restarting', 'rolled-back'].includes(entry.phase as string) ||
        typeof entry.operationId !== 'string' || !entry.operationId ||
        !entry.previous || !entry.target) throw new Error('Invalid switch journal state');
    if (entry.journalVersion === undefined && entry.previousProvider === undefined && entry.targetProvider === undefined)
      return Object.freeze(v2); // Valid P5 legacy journal, predating versioned IDs.
    if (entry.journalVersion !== 2 || !entry.previousProvider || !entry.targetProvider)
      throw new Error('Incomplete provider pins');
    const pins = [parseBrowserSwitchProviderPin(entry.previousProvider), parseBrowserSwitchProviderPin(entry.targetProvider)];
    const previous = entry.previous as Record<string, unknown>;
    const target = entry.target as Record<string, unknown>;
    if (previous.type !== pins[0].reference.providerId || target.type !== pins[1].reference.providerId) {
      throw new Error('Recovery journal provider pins do not match configured types');
    }
    return Object.freeze([...v2, ...pins.filter(pin => pin.reference.origin === 'installed-package').map(pin => ({
      providerId: pin.reference.providerId, version: pin.reference.version,
      origin: 'installed-package' as const, artifactSha256: pin.reference.artifactSha256!,
    }))]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze([]);
    throw new BrowserPackageStoreError('CORRUPT_METADATA',
      'Browser switch journal is unreadable; refuse package removal until recovery');
  }
}
