import * as path from 'node:path';
import { readSafeBrowserSwitchJournalJson } from '../browser-switch-journal-file';
import { BrowserV2SwitchJournalStore, v2SwitchJournalPath } from './browser-v2-switch-journal';
import { matchesBrowserProviderPin, parseBrowserSwitchProviderPin } from './browser-switch-provider-pin';
import type { BrowserRegistrySnapshot } from '../browser.manager';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';
import { sameBrowserReference } from '../contracts/browser-package-reference';

const incomplete = (phase: unknown): boolean => phase === 'prepared' || phase === 'rollback-prepared';

/** One recovery projection for admission and restoration; historical journal formats
 * remain on disk. Never choose between conflicting records or ignore corrupt JSON. */
function readRecovery(directory: string) {
  const direct = readSafeBrowserSwitchJournalJson(path.join(directory, '.browser-switch.json'));
  const managed = new BrowserV2SwitchJournalStore(v2SwitchJournalPath(directory)).read();
  if (direct !== null && managed !== null) throw new Error('BROWSER_SWITCH_JOURNALS_CONFLICT');
  if (direct === null) return { direct: null, managed };
  if (typeof direct !== 'object' || Array.isArray(direct)) throw new Error('BROWSER_SWITCH_RESTORE_JOURNAL_INVALID');
  const journal = direct as Record<string, unknown>;
  if (!['prepared', 'restarting', 'rollback-prepared', 'rollback-restarting', 'verified', 'rolled-back'].includes(journal.phase as string) ||
      typeof journal.operationId !== 'string' || !journal.operationId || !journal.previous || !journal.target)
    throw new Error('BROWSER_SWITCH_RESTORE_JOURNAL_INVALID');
  if (journal.automaticVerification !== undefined && (journal.automaticVerification !== true ||
      journal.journalVersion !== 2 || !Array.isArray(journal.previouslyActive) || !Array.isArray(journal.previouslyReady)))
    throw new Error('BROWSER_SWITCH_RESTORE_JOURNAL_INVALID');
  const ids = journal.previouslyActive;
  if (ids !== undefined && (!Array.isArray(ids) || ids.length > 500 || !ids.every(id => typeof id === 'string') || new Set(ids).size !== ids.length))
    throw new Error('BROWSER_SWITCH_RESTORE_JOURNAL_INVALID');
  return { direct: journal, managed: null };
}

/** During an unresolved maintenance reboot, restore only captured sessions, and
 * never start automatically while a drain/configuration commit is incomplete. */
export function browserSwitchRestoreIds(directory = path.resolve(process.cwd(), 'data'), automaticOnly = false): ReadonlySet<string> | null {
  const { direct, managed } = readRecovery(directory);
  if (managed) {
    if (automaticOnly && !managed.automaticVerification) return null;
    if (['verified', 'rolled-back', 'aborted'].includes(managed.phase)) return null;
    if (incomplete(managed.phase)) return new Set();
    return new Set(managed.previouslyActive ?? []);
  }
  if (!direct || (automaticOnly && direct.automaticVerification !== true) || ['verified', 'rolled-back'].includes(direct.phase as string)) return null;
  if (incomplete(direct.phase)) return new Set();
  return new Set((direct.previouslyActive as string[] | undefined) ?? []);
}

/** Also covers explicit starts and reconnects after a failed transaction. */
export function assertBrowserSwitchAdmissionAllowed(directory = path.resolve(process.cwd(), 'data')): void {
  const { direct, managed } = readRecovery(directory);
  if (incomplete(direct?.phase) || incomplete(managed?.phase))
    throw new Error('BROWSER_SWITCH_RECOVERY_REQUIRED');
}

/** A journal commit is not proof that the currently loaded configuration is the
 * intended generation. Check the actual engine input and immutable registry before
 * creating an adapter. This also catches a commit whose directory sync failed
 * after rename, while the previous runtime is still loaded. */
export function assertBrowserSwitchRuntimeAllowed(
  loaded: { type: string; executablePath: string; profileBasePath: string },
  registry: BrowserRegistrySnapshot,
  managedReference: InstalledBrowserReference | undefined,
  directory = path.resolve(process.cwd(), 'data'),
): void {
  const { direct, managed } = readRecovery(directory);
  if (incomplete(direct?.phase) || incomplete(managed?.phase))
    throw new Error('BROWSER_SWITCH_RECOVERY_REQUIRED');
  if (managed) {
    const pin = ['restarting', 'awaiting-verification', 'verified'].includes(managed.phase)
      ? managed.targetProvider : managed.previousProvider;
    if (pin.reference.origin === 'installed-package') {
      if (!managedReference || !sameBrowserReference(pin.reference, managedReference))
        throw new Error('BROWSER_SWITCH_LOADED_PROVIDER_MISMATCH');
    } else if (managedReference || loaded.type !== pin.reference.providerId ||
        !matchesBrowserProviderPin(registry, loaded.type, pin)) {
      throw new Error('BROWSER_SWITCH_LOADED_PROVIDER_MISMATCH');
    }
  }
  if (direct) {
    if (managedReference) throw new Error('BROWSER_SWITCH_LOADED_PROVIDER_MISMATCH');
    // Do not turn an old terminal journal into a new persistent configuration
    // authority. Pending transactions, however, must match exactly.
    if (direct.phase !== 'restarting' && direct.phase !== 'rollback-restarting') return;
    const rollback = direct.phase === 'rollback-restarting';
    const config = (rollback ? direct.previous : direct.target) as Record<string, unknown>;
    if (!config || typeof config.type !== 'string' || typeof config.executablePath !== 'string' ||
        typeof config.profileBasePath !== 'string' || !config.profileBasePath ||
        loaded.type !== config.type || loaded.executablePath !== config.executablePath ||
        path.resolve(loaded.profileBasePath) !== path.resolve(config.profileBasePath))
      throw new Error('BROWSER_SWITCH_LOADED_CONFIGURATION_MISMATCH');
    const pin = rollback ? direct.previousProvider : direct.targetProvider;
    if (direct.journalVersion !== undefined || direct.previousProvider !== undefined || direct.targetProvider !== undefined) {
      if (direct.journalVersion !== 2 || !direct.previousProvider || !direct.targetProvider ||
          !matchesBrowserProviderPin(registry, loaded.type, parseBrowserSwitchProviderPin(pin)))
        throw new Error('BROWSER_SWITCH_LOADED_PROVIDER_MISMATCH');
    }
  }
}

/** An unfinished activation may have lost sessions during target startup. Preserve
 * the original captured intent, not merely the subset that successfully launched.
 * After verified activation, the current running set is the operator's new intent. */
export function browserRollbackRestoreIds(phase: string, captured: readonly string[] | undefined,
  live: readonly string[]): string[] {
  return [...new Set(phase === 'verified' ? live : [...(captured ?? []), ...live])];
}
