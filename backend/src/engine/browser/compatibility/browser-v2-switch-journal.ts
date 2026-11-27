import { createLogger, LogLevel } from '../../../common/services/logger.service';
import { lifecycleEvent } from '../../../common/services/logging/log-lifecycle';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  assertSafeBrowserSwitchJournalPath, MAX_BROWSER_SWITCH_JOURNAL_BYTES,
  readSafeBrowserSwitchJournalJson,
} from '../browser-switch-journal-file';
import { parseBrowserSwitchProviderPin, type BrowserSwitchProviderPin } from './browser-switch-provider-pin';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';

export type BrowserV2SwitchPhase =
  | 'prepared' | 'restarting' | 'awaiting-verification' | 'verified'
  | 'rollback-prepared' | 'rollback-restarting' | 'rolled-back' | 'aborted';

/** Separate from the V1 profile-copy journal. No V1 settings are overwritten. */
export interface BrowserV2SwitchJournal {
  readonly journalVersion: 3;
  readonly operationId: string;
  readonly createdAt: string;
  readonly phase: BrowserV2SwitchPhase;
  readonly revision: number;
  readonly previousProvider: BrowserSwitchProviderPin;
  readonly targetProvider: BrowserSwitchProviderPin;
  readonly profilePolicy: 'fresh-isolated';
  /** Warn-only optional capabilities are not activation blockers. */
  readonly featureWarningCodes: readonly string[];
  /** DB session IDs READY before drain. Optional for pre-I5f recovery journals. */
  readonly previouslyReady?: readonly string[];
  readonly previouslyActive?: readonly string[];
  /** Opt-in persisted by the unified Save API, never inferred for legacy journals. */
  readonly automaticVerification?: true;
}

export class BrowserV2SwitchJournalError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'BrowserV2SwitchJournalError'; }
}
const refuse = (code: string): never => { throw new BrowserV2SwitchJournalError(code); };
const CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const transitions: Record<BrowserV2SwitchPhase, readonly BrowserV2SwitchPhase[]> = {
  prepared: ['restarting', 'aborted', 'rollback-prepared'],
  restarting: ['awaiting-verification', 'rollback-prepared', 'rollback-restarting'],
  'awaiting-verification': ['verified', 'rollback-prepared', 'rollback-restarting'],
  verified: ['rollback-prepared', 'rollback-restarting'],
  'rollback-prepared': ['rollback-restarting'],
  'rollback-restarting': ['rolled-back'],
  'rolled-back': [], aborted: [],
};

function samePin(a: BrowserSwitchProviderPin, b: BrowserSwitchProviderPin): boolean {
  return a.reference.origin === b.reference.origin &&
    a.reference.providerId === b.reference.providerId &&
    a.reference.version === b.reference.version &&
    a.reference.artifactSha256 === b.reference.artifactSha256 &&
    a.runtimeKind === b.runtimeKind && a.profileKind === b.profileKind &&
    a.compatibilityReportSha256 === b.compatibilityReportSha256;
}

export function parseBrowserV2SwitchJournal(raw: unknown): BrowserV2SwitchJournal {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) refuse('V2_SWITCH_JOURNAL_INVALID');
  const obj = raw as Record<string, unknown>;
  const requiredFields = ['journalVersion', 'operationId', 'createdAt', 'phase', 'revision',
    'previousProvider', 'targetProvider', 'profilePolicy', 'featureWarningCodes'];
  const allowedFields = [...requiredFields, 'previouslyReady', 'previouslyActive', 'automaticVerification'];
  const keys = Object.keys(obj);
  // Existing I5d journals do not carry `previouslyReady`; they must remain
  // readable for recovery, although READY verification requires manual review.
  if (keys.some(key => !allowedFields.includes(key)) ||
      requiredFields.some(key => !Object.prototype.hasOwnProperty.call(obj, key)) ||
      (Object.prototype.hasOwnProperty.call(obj, 'previouslyActive') && (!Array.isArray(obj.previouslyActive) ||
        obj.previouslyActive.length > 500 || !obj.previouslyActive.every(id => typeof id === 'string' && UUID.test(id)) ||
        new Set(obj.previouslyActive).size !== obj.previouslyActive.length)) ||
      (obj.automaticVerification !== undefined && (obj.automaticVerification !== true ||
        obj.previouslyActive === undefined || obj.previouslyReady === undefined)) ||
      obj.journalVersion !== 3 || typeof obj.operationId !== 'string' || !UUID.test(obj.operationId) ||
      typeof obj.createdAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(obj.createdAt) ||
      !Number.isFinite(Date.parse(obj.createdAt)) ||
      typeof obj.phase !== 'string' || !Object.hasOwn(transitions, obj.phase) ||
      typeof obj.revision !== 'number' || !Number.isSafeInteger(obj.revision) || obj.revision < 0 ||
      obj.profilePolicy !== 'fresh-isolated' || !Array.isArray(obj.featureWarningCodes) ||
      obj.featureWarningCodes.length > 64 ||
      (obj.previouslyReady !== undefined && (!Array.isArray(obj.previouslyReady) ||
        obj.previouslyReady.length > 500 ||
        !obj.previouslyReady.every(id => typeof id === 'string' && UUID.test(id)) ||
        new Set(obj.previouslyReady).size !== obj.previouslyReady.length)) ||
      !obj.featureWarningCodes.every(value => typeof value === 'string' && CODE.test(value)))
    refuse('V2_SWITCH_JOURNAL_INVALID');
  let previousProvider: BrowserSwitchProviderPin;
  let targetProvider: BrowserSwitchProviderPin;
  try {
    previousProvider = parseBrowserSwitchProviderPin(obj.previousProvider);
    targetProvider = parseBrowserSwitchProviderPin(obj.targetProvider);
  } catch { return refuse('V2_SWITCH_PROVIDER_PIN_INVALID'); }
  if (targetProvider.reference.origin !== 'installed-package' ||
      targetProvider.runtimeKind !== 'managed-cdp' || targetProvider.profileKind !== 'isolated-volume' ||
      samePin(previousProvider, targetProvider)) refuse('V2_SWITCH_PROVIDER_PIN_INVALID');
  return Object.freeze({
    journalVersion: 3 as const, operationId: obj.operationId as string, createdAt: obj.createdAt as string,
    phase: obj.phase as BrowserV2SwitchPhase, revision: obj.revision as number,
    previousProvider, targetProvider, profilePolicy: 'fresh-isolated' as const,
    featureWarningCodes: Object.freeze([...obj.featureWarningCodes as string[]]),
    ...(obj.automaticVerification === true ? { automaticVerification: true as const } : {}),
    ...(obj.previouslyActive !== undefined ? { previouslyActive: Object.freeze([...(obj.previouslyActive as string[])]) } : {}),
    ...(obj.previouslyReady !== undefined ? { previouslyReady: Object.freeze([...(obj.previouslyReady as string[])]) } : {}),
  });
}

export function v2SwitchJournalPath(directory = path.resolve(process.cwd(), 'data')): string {
  return path.join(directory, '.browser-v2-switch.json');
}

/**
 * Fail-closed V2 recovery record. It prepares/pins an exact target, but NEVER
 * changes browser selection, drains sessions, starts a process or marks a
 * package active. A future trusted switch orchestrator must supply the checks
 * for each state transition. No process-independent lock expiry is accepted.
 */
export class BrowserV2SwitchJournalStore {
  private readonly logger = createLogger('BrowserActivationJournal');
  private observe(journal: BrowserV2SwitchJournal, previousStatus?: BrowserV2SwitchPhase): void {
    lifecycleEvent(this.logger, journal.phase === 'aborted' ? LogLevel.WARN : LogLevel.INFO, 'browser.activation.state_changed', 'activateBrowser', 'Activation journal state persisted', { switchId: journal.operationId, previousStatus, nextStatus: journal.phase, revision: journal.revision, browserProviderId: journal.targetProvider.reference.providerId });
  }
  constructor(readonly filename = v2SwitchJournalPath(), private readonly clusterMode = false) {}

  read(): BrowserV2SwitchJournal | null {
    const raw = readSafeBrowserSwitchJournalJson(this.filename);
    return raw === null ? null : parseBrowserV2SwitchJournal(raw);
  }

  private async withExclusiveLock<T>(work: () => Promise<T>): Promise<T> {
    if (this.clusterMode) refuse('V2_SWITCH_DISTRIBUTED_LOCK_REQUIRED');
    const lockDir = `${this.filename}.lock`;
    assertSafeBrowserSwitchJournalPath(this.filename);
    fs.mkdirSync(path.dirname(this.filename), { recursive: true, mode: 0o700 });
    assertSafeBrowserSwitchJournalPath(this.filename);
    try { fs.mkdirSync(lockDir, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') refuse('V2_SWITCH_RECOVERY_LOCK_EXISTS');
      throw error;
    }
    // A crash leaves the lock directory behind. An ordinary in-process error
    // can unlock: the next owner must independently parse the journal and
    // will reject any incomplete or corrupt publication before proceeding.
    try { return await work(); }
    finally { fs.rmdirSync(lockDir); }
  }

  private write(journal: BrowserV2SwitchJournal): void {
    assertSafeBrowserSwitchJournalPath(this.filename);
    const bytes = Buffer.from(JSON.stringify(journal, null, 2) + '\n');
    if (bytes.length > MAX_BROWSER_SWITCH_JOURNAL_BYTES) refuse('V2_SWITCH_JOURNAL_TOO_LARGE');
    const temp = `${this.filename}.${randomUUID()}.tmp`;
    let fd: number | undefined;
    try {
      fd = fs.openSync(temp, 'wx', 0o600);
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      assertSafeBrowserSwitchJournalPath(this.filename);
      fs.renameSync(temp, this.filename);
      try {
        const parent = fs.openSync(path.dirname(this.filename), 'r');
        try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
      } catch (error) { if (process.platform !== 'win32') throw error; }
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      try { fs.unlinkSync(temp); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }

  /** Prepare exact-version pins after caller checks signed artifact and trusted readiness. */
  prepare(input: {
    previousProvider: BrowserSwitchProviderPin;
    targetProvider: BrowserSwitchProviderPin;
    featureWarningCodes?: readonly string[];
    previouslyReady?: readonly string[];
    previouslyActive?: readonly string[];
    automaticVerification?: true;
  }, assertTrustedReadiness: () => Promise<void>): Promise<BrowserV2SwitchJournal> {
    return this.withExclusiveLock(async () => {
      if (this.read() !== null) refuse('V2_SWITCH_JOURNAL_ALREADY_EXISTS');
      if (typeof assertTrustedReadiness !== 'function') refuse('V2_SWITCH_TRUST_REQUIRED');
      const operationId = randomUUID();
      const planned = parseBrowserV2SwitchJournal({
        journalVersion: 3, operationId, createdAt: new Date().toISOString(),
        phase: 'prepared', revision: 0, profilePolicy: 'fresh-isolated',
        previousProvider: input.previousProvider, targetProvider: input.targetProvider,
        featureWarningCodes: [...(input.featureWarningCodes ?? [])],
        ...(input.automaticVerification === true ? { automaticVerification: true } : {}),
        ...(input.previouslyActive ? { previouslyActive: [...input.previouslyActive] } : {}),
        ...(input.previouslyReady ? { previouslyReady: [...input.previouslyReady] } : {}),
      });
      await assertTrustedReadiness();
      // Nothing is written if the private verifier rejects or changes the pin.
      if (this.read() !== null) refuse('V2_SWITCH_JOURNAL_ALREADY_EXISTS');
      this.write(planned);
      this.observe(planned);
      return planned;
    });
  }

  /** Future orchestrator only; the caller must attest the actual session/drain gate. */
  transition(operationId: string, expectedRevision: number, next: BrowserV2SwitchPhase,
    assertTransitionSafe: () => Promise<void>, rollbackActive?: readonly string[]): Promise<BrowserV2SwitchJournal> {
    return this.withExclusiveLock(async () => {
      const current = this.read();
      if (!current || current.operationId !== operationId || current.revision !== expectedRevision)
        return refuse('V2_SWITCH_STALE_GENERATION');
      if (!transitions[current.phase].includes(next)) refuse('V2_SWITCH_INVALID_TRANSITION');
      if (typeof assertTransitionSafe !== 'function') refuse('V2_SWITCH_TRUST_REQUIRED');
      await assertTransitionSafe();
      const fresh = this.read();
      if (!fresh || fresh.operationId !== operationId || fresh.revision !== expectedRevision ||
          !samePin(fresh.previousProvider, current.previousProvider) ||
          !samePin(fresh.targetProvider, current.targetProvider))
        refuse('V2_SWITCH_CHANGED_DURING_TRANSITION');
      if (rollbackActive !== undefined && next !== 'rollback-restarting' && next !== 'rollback-prepared') refuse('V2_SWITCH_INVALID_TRANSITION');
      const changed = parseBrowserV2SwitchJournal({ ...current, phase: next, revision: current.revision + 1,
        ...(rollbackActive !== undefined ? { previouslyActive: [...rollbackActive] } : {}) });
      this.write(changed);
      this.observe(changed, current.phase);
      return changed;
    });
  }

  /** Never clear an unverified switch: rollback pins protect both versions. */
  clearTerminal(operationId: string, assertNoSessionsUseEitherProvider: () => Promise<void>): Promise<void> {
    return this.withExclusiveLock(async () => {
      const current = this.read();
      if (!current || current.operationId !== operationId ||
          !['verified', 'rolled-back', 'aborted'].includes(current.phase))
        return refuse('V2_SWITCH_RECOVERY_INCOMPLETE');
      if (typeof assertNoSessionsUseEitherProvider !== 'function') refuse('V2_SWITCH_TRUST_REQUIRED');
      await assertNoSessionsUseEitherProvider();
      const fresh = this.read();
      if (!fresh || fresh.operationId !== current.operationId || fresh.revision !== current.revision)
        refuse('V2_SWITCH_CHANGED_DURING_TRANSITION');
      // This operation cannot clear the actual active-pointer retention check.
      fs.unlinkSync(this.filename);
    });
  }
}

/** Package removal must retain both sides, even if not currently active. */
export function readV2JournalProtectedPackages(filename = v2SwitchJournalPath()): readonly InstalledBrowserReference[] {
  const value = readSafeBrowserSwitchJournalJson(filename);
  if (value === null) return Object.freeze([]);
  const journal = parseBrowserV2SwitchJournal(value);
  const pins = [journal.previousProvider, journal.targetProvider];
  return Object.freeze(pins
    .filter(pin => pin.reference.origin === 'installed-package')
    .map(pin => Object.freeze({ ...pin.reference, origin: 'installed-package' as const,
      artifactSha256: pin.reference.artifactSha256! })));
}
