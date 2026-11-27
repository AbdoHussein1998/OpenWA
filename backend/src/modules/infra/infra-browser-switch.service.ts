import { browserRollbackRestoreIds } from '../../engine/browser/compatibility/browser-switch-restore';
import { incompatibleBrowserSessions } from '../../engine/browser/compatibility/browser-switch-network';
import {
  BadRequestException, ConflictException, Injectable, Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Repository } from 'typeorm';
import { BrowserProfileManager } from '../../engine/browser/browser-profile.manager';
import { assertSafeBrowserSwitchJournalPath, MAX_BROWSER_SWITCH_JOURNAL_BYTES,
  readSafeBrowserSwitchJournalJson } from '../../engine/browser/browser-switch-journal-file';
import { BrowserManager, getLegacyBrowserManager } from '../../engine/browser/browser.manager';
import { BrowserSwitchGate } from '../../engine/browser/browser-switch-gate';
import { ShutdownService } from '../../common/services/shutdown.service';
import { createLogger } from '../../common/services/logger.service';
import { SessionService } from '../session/session.service';
import { SessionOwnershipService } from '../session/session-ownership.service';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { isEnvPinned } from '../../config/env-precedence';
import { generatedEnvPath, readGeneratedEnv } from './generated-env';
import { InfraBrowserService, type BrowserConfigurationView } from './infra-browser.service';
import { BrowserV2SwitchJournalStore } from '../../engine/browser/compatibility/browser-v2-switch-journal';
import { BrowserPackagePaths } from '../../engine/browser/package-store/browser-package-paths';
import { matchesBrowserProviderPin, parseBrowserSwitchProviderPin, pinBrowserProvider,
  type BrowserSwitchProviderPin } from '../../engine/browser/compatibility/browser-switch-provider-pin';

/** Only one local activation at once. Original browser profiles are NEVER modified or deleted. */
type SwitchPhase = 'prepared' | 'restarting' | 'verified' | 'rollback-prepared' | 'rollback-restarting' | 'rolled-back';
export type BrowserMigrationMode = 'copy' | 'fresh';

export interface BrowserSwitchJournal {
  operationId: string;
  createdAt: string;
  phase: SwitchPhase;
  mode: BrowserMigrationMode;
  previous: BrowserConfigurationView;
  target: BrowserConfigurationView;
  /** Sessions READY before stopping; verification must observe them READY again. */
  previouslyReady: string[];
  previouslyActive?: string[];
  automaticVerification?: true;
  profileNames: string[];
  /** P7 journals pin both providers to the same registry snapshot used by preflight. */
  journalVersion?: 2;
  previousProvider?: BrowserSwitchProviderPin;
  targetProvider?: BrowserSwitchProviderPin;
}

export interface BrowserSwitchStatus {
  phase: 'idle' | SwitchPhase | 'awaiting-verification';
  operationId?: string;
  mode?: BrowserMigrationMode;
  previous?: BrowserConfigurationView;
  target?: BrowserConfigurationView;
  previouslyReady?: string[];
  automaticVerification?: true;
  readyNow?: string[];
  details?: string;
  previousProvider?: BrowserSwitchProviderPin;
  targetProvider?: BrowserSwitchProviderPin;
}

/**
 * Single-node browser activation, with explicit offline profile cloning and retained rollback source.
 * This is NOT a distributed cluster coordinator or an automatic compatibility oracle.
 * A production multi-replica deployment must use an external maintenance lock/orchestrator.
 */
@Injectable()
export class InfraBrowserSwitchService {
  private readonly logger = createLogger('InfraBrowserSwitchService');
  private busy = false;

  constructor(
    private readonly browsers: InfraBrowserService,
    private readonly sessions: SessionService,
    private readonly ownership: SessionOwnershipService,
    private readonly gate: BrowserSwitchGate,
    private readonly shutdown: ShutdownService,
    private readonly config: ConfigService,
    @InjectRepository(Session, 'data') private readonly sessionRepo: Repository<Session>,
    @Optional() private readonly browserManager?: BrowserManager,
  ) {}

  private get journalPath(): string {
    return path.resolve(process.cwd(), 'data', '.browser-switch.json');
  }

  private readJournal(): BrowserSwitchJournal | null {
    const file = this.journalPath;
    try {
      // Only an absent journal is idle. Unsafe ancestors, oversized files and
      // invalid JSON must never be interpreted as an empty recovery record.
      const value = readSafeBrowserSwitchJournalJson(file);
      if (value === null) return null;
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid browser switch journal');
      const entry = value as Partial<BrowserSwitchJournal>;
      const validConfig = (config: unknown): config is BrowserConfigurationView =>
        !!config && typeof config === 'object' &&
        typeof (config as BrowserConfigurationView).type === 'string' &&
        typeof (config as BrowserConfigurationView).executablePath === 'string' &&
        typeof (config as BrowserConfigurationView).profileBasePath === 'string';
      if (typeof entry.operationId !== 'string' || !validConfig(entry.previous) ||
          !validConfig(entry.target) || !entry.phase ||
          !['prepared', 'restarting', 'verified', 'rollback-prepared', 'rollback-restarting', 'rolled-back'].includes(entry.phase) ||
          !['copy', 'fresh'].includes(entry.mode || '') ||
          !Array.isArray(entry.profileNames) ||
          !entry.profileNames.every(name => typeof name === 'string' && /^[a-zA-Z0-9-]{1,50}$/.test(name)) ||
          !Array.isArray(entry.previouslyReady) ||
          !entry.previouslyReady.every(id => typeof id === 'string') ||
          (entry.automaticVerification !== undefined && (entry.automaticVerification !== true ||
            entry.journalVersion !== 2 || entry.previouslyActive === undefined)) ||
          (entry.previouslyActive !== undefined && (!Array.isArray(entry.previouslyActive) ||
            entry.previouslyActive.length > 500 || !entry.previouslyActive.every(id => typeof id === 'string') ||
            new Set(entry.previouslyActive).size !== entry.previouslyActive.length))) {
        throw new Error('Incomplete or malformed browser switch journal');
      }
      // Legacy P5 journals have no provider pins. P7 journals MUST carry both;
      // a truncated or forged pin is not an idle/recoverable journal.
      if (['prepared', 'rollback-prepared'].includes(entry.phase) &&
          (entry.previouslyActive === undefined || entry.journalVersion !== 2))
        throw new Error('Incomplete prepared switch journal');
      const hasPins = entry.journalVersion !== undefined || entry.previousProvider !== undefined ||
        entry.targetProvider !== undefined;
      if (hasPins) {
        if (entry.journalVersion !== 2 || !entry.previousProvider || !entry.targetProvider)
          throw new Error('Missing switch provider pins');
        const previous = parseBrowserSwitchProviderPin(entry.previousProvider);
        const target = parseBrowserSwitchProviderPin(entry.targetProvider);
        if (previous.reference.providerId !== entry.previous!.type ||
            target.reference.providerId !== entry.target!.type)
          throw new Error('Switch provider pin mismatches configured browser type');
        entry.previousProvider = previous;
        entry.targetProvider = target;
      }
      return entry as BrowserSwitchJournal;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      // Never interpret a corrupt recovery journal as "idle": that could overwrite rollback data.
      throw new ConflictException('Browser switch recovery journal is invalid or unreadable; manual recovery required');
    }
  }

  private async writeJournal(entry: BrowserSwitchJournal): Promise<void> {
    const filename = this.journalPath;
    assertSafeBrowserSwitchJournalPath(filename);
    await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
    assertSafeBrowserSwitchJournalPath(filename);
    const bytes = Buffer.from(JSON.stringify(entry, null, 2) + '\n', 'utf8');
    if (bytes.length > MAX_BROWSER_SWITCH_JOURNAL_BYTES) {
      throw new ConflictException('Browser switch recovery journal exceeds size limit');
    }
    const temporary = `${filename}.${randomUUID()}.tmp`;
    try {
      const handle = await fs.open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      // Recheck parent after staging to avoid publishing via an unexpected path.
      assertSafeBrowserSwitchJournalPath(filename);
      await fs.rename(temporary, filename);
      await fs.chmod(filename, 0o600);
      try {
        const parent = await fs.open(path.dirname(filename), 'r');
        try { await parent.sync(); } finally { await parent.close(); }
      } catch (error) { if (process.platform !== 'win32') throw error; }
    } finally {
      // A failed write must not leave a misleading staged recovery journal.
      await fs.rm(temporary, { force: true });
    }
  }

  getStatus(): BrowserSwitchStatus {
    const journal = this.readJournal();
    if (!journal) return { phase: 'idle' };
    const running = this.browsers.getSelection().running;
    const matches = (a: BrowserConfigurationView, b: BrowserConfigurationView) =>
      a.type === b.type && a.executablePath === b.executablePath &&
      path.resolve(a.profileBasePath) === path.resolve(b.profileBasePath);
    const targetStillPinned = !journal.targetProvider || matchesBrowserProviderPin(
      (this.browserManager ?? getLegacyBrowserManager()).snapshot(), journal.target.type, journal.targetProvider);
    const previousStillPinned = !journal.previousProvider || matchesBrowserProviderPin(
      (this.browserManager ?? getLegacyBrowserManager()).snapshot(), journal.previous.type, journal.previousProvider);
    const phase = journal.phase === 'restarting' && matches(running, journal.target) && targetStillPinned
      ? 'awaiting-verification'
      : journal.phase === 'rollback-restarting' && journal.previouslyActive === undefined && matches(running, journal.previous) && previousStillPinned
        ? 'rolled-back' : journal.phase;
    return {
      phase, operationId: journal.operationId, mode: journal.mode,
      previous: journal.previous, target: journal.target,
      previouslyReady: journal.previouslyReady,
      ...(journal.automaticVerification ? { automaticVerification: true as const } : {}),
      previousProvider: journal.previousProvider, targetProvider: journal.targetProvider,
    };
  }

  /**
   * V1 and V2 switches cannot run concurrently. A separate V2 recovery journal
   * is never an excuse to overwrite the legacy V1 switch record or settings.
   * V1 rollback/verification remain available to recover an already-running V1
   * transaction; new activation and configuration writes are denied.
   */
  private assertNoVersionedSwitchJournal(): void {
    try {
      // A committed V2 pointer remains authoritative after its recovery journal
      // is cleared. The V1 restart/config path must not silently override it.
      const active = new BrowserPackagePaths().activePointer;
      if (readSafeBrowserSwitchJournalJson(active) !== null) {
        throw new ConflictException('An installed V2 browser is active; switch or roll back through the versioned workflow');
      }
      if (new BrowserV2SwitchJournalStore().read() !== null) {
        throw new ConflictException('Versioned V2 browser switch journal exists; resolve its recovery state first');
      }
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      throw new ConflictException('Versioned V2 browser switch journal is unsafe; manual recovery required');
    }
  }

  /** Block all browser setting edits while the journal is unresolved. */
  assertConfigEditable(config: { engine?: {
    browserType?: unknown; browserExecutablePath?: unknown; browserProfileBasePath?: unknown;
  } }): void {
    const engine = config.engine;
    if (engine && (engine.browserType !== undefined || engine.browserExecutablePath !== undefined ||
        engine.browserProfileBasePath !== undefined)) {
      if (this.busy || this.gate.switching) throw new ConflictException('Browser switch operation is in progress');
      this.assertNoVersionedSwitchJournal();
      const phase = this.getStatus().phase;
      if (!['idle', 'verified', 'rolled-back'].includes(phase)) {
        throw new ConflictException('Browser activation is unresolved; verify or roll back before editing browser settings');
      }
    }
  }

  /** The legacy restart route must not bypass the Phase 5 safe migration path. */
  assertLegacyRestartAllowed(): void {
    if (this.gate.switching) throw new ConflictException('Browser switch operation is in progress');
    this.assertNoVersionedSwitchJournal();
    const { pendingRestart } = this.browsers.getSelection();
    const phase = this.getStatus().phase;
    if (!['idle', 'verified', 'rolled-back'].includes(phase)) {
      throw new ConflictException(`Browser switch is ${phase}; complete verification or rollback before using /infra/restart`);
    }
    if (pendingRestart && this.config.get<string>('engine.type') === 'whatsapp-web.js') {
      throw new ConflictException('Browser settings pending: use /infra/browsers/activate instead of /infra/restart');
    }
  }

  private assertUnpinned(): void {
    const pinned = ['BROWSER_TYPE', 'BROWSER_EXECUTABLE_PATH', 'BROWSER_PROFILE_BASE_PATH']
      .filter(key => isEnvPinned(key));
    if (pinned.length) throw new ConflictException(`Browser settings are pinned by host/project environment: ${pinned.join(', ')}`);
  }

  private async assertSingleNodeOwnership(): Promise<void> {
    // A foreign live lease means another process can launch into a profile while we clone it.
    const records = await this.sessionRepo.find({
      select: { id: true, nodeId: true, leaseExpiresAt: true },
    });
    const now = Date.now();
    const peers = records.filter(record => record.nodeId && record.nodeId !== this.ownership.nodeId &&
      record.leaseExpiresAt && new Date(record.leaseExpiresAt).getTime() > now);
    if (peers.length > 0) {
      throw new ConflictException(`Browser activation rejected: ${peers.length} session(s) have live foreign-node leases`);
    }
  }

  private static async verifyNoSymlinks(root: string): Promise<void> {
    const resolved = path.resolve(root);
    const parsed = path.parse(resolved);
    let current = parsed.root;
    for (const segment of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      try {
        if ((await fs.lstat(current)).isSymbolicLink()) {
          throw new BadRequestException(`Browser profile path contains a symbolic link: ${current}`);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }

  private static assertSeparatedRoots(previous: string, target: string): void {
    const source = path.resolve(previous);
    const destination = path.resolve(target);
    const relative = path.relative(source, destination);
    const reverse = path.relative(destination, source);
    if (!relative || !reverse || (!relative.startsWith('..' + path.sep) && relative !== '..') ||
        (!reverse.startsWith('..' + path.sep) && reverse !== '..')) {
      throw new BadRequestException('Use a separate, non-nested browser profile root for a browser change');
    }
  }

  private async assertEmptyTarget(destination: string): Promise<void> {
    await InfraBrowserSwitchService.verifyNoSymlinks(destination);
    try {
      const listing = await fs.readdir(destination);
      if (listing.length > 0) throw new ConflictException('Destination browser profile directory must be empty');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private async cloneProfiles(source: string, destination: string, names: string[]): Promise<void> {
    await fs.mkdir(destination, { recursive: true, mode: 0o700 });
    for (const name of names) {
      if (!/^[a-zA-Z0-9-]{1,50}$/.test(name)) throw new BadRequestException('Invalid session profile directory name');
      const from = path.join(source, name);
      const to = path.join(destination, name);
      let stat: import('node:fs').Stats;
      try { stat = await fs.lstat(from); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
      if (!stat.isDirectory()) throw new ConflictException(`Unsafe source browser profile directory: ${name}`);
      // Authentication is sensitive; do not follow symlinks or special files anywhere in the tree.
      await fs.cp(from, to, {
        recursive: true, force: false, errorOnExist: true, preserveTimestamps: true,
        filter: async (item: string) => {
          const entry = await fs.lstat(item);
          if (!entry.isDirectory() && !entry.isFile()) {
            throw new ConflictException('Profile contains a symlink or special file; refusing migration');
          }
          return true;
        },
      });
    }
  }

  private async assertSourceSafe(root: string, names: string[]): Promise<void> {
    await InfraBrowserSwitchService.verifyNoSymlinks(root);
    const manager = new BrowserProfileManager(root, [], this.browserManager ?? getLegacyBrowserManager());
    for (const name of names) {
      // The profile lease is outside the profile dir; a stale or remote lock must block copying.
      await manager.assertProfileUnlocked(name);
      await manager.assertNoConflictingBrowserProcesses(name, this.logger);
    }
  }

  async activate(mode: BrowserMigrationMode, singleNodeConfirmed: boolean, automaticVerification = false): Promise<{
    accepted: true; restarting: true; operationId: string; profilesCopied: number;
  }> {
    if (this.busy) throw new ConflictException('Browser switch operation already running');
    this.assertNoVersionedSwitchJournal();
    if (!singleNodeConfirmed) throw new BadRequestException('Confirm the deployment is in single-node maintenance mode');
    if (mode !== 'copy' && mode !== 'fresh') throw new BadRequestException('Unknown browser profile migration mode');
    const releaseMaintenance = this.gate.reserveMaintenance();
    this.busy = true;
    const token = randomUUID();
    let fenced = false;
    const attemptedStops: string[] = [];
    let restartCommitted = false;
    try {
      const current = this.getStatus();
      if (current.phase !== 'idle') {
        throw new ConflictException(`Existing browser switch is ${current.phase}; verify or roll back first`);
      }
      if (this.config.get<string>('engine.type') !== 'whatsapp-web.js') {
        throw new ConflictException('Browser switch applies only when WhatsApp Web.js is the running engine');
      }
      const selection = this.browsers.getSelection();
      if (!selection.pendingRestart || selection.running.type === selection.configured.type &&
          selection.running.executablePath === selection.configured.executablePath &&
          selection.running.profileBasePath === selection.configured.profileBasePath) {
        throw new ConflictException('No saved browser change is pending activation');
      }
      if (selection.blockedByPluginOverride) throw new ConflictException('WhatsApp engine plugin overrides browser settings');
      this.assertUnpinned();
      // Resolve both identities from one immutable snapshot before draining ANY session.
      const registry = (this.browserManager ?? getLegacyBrowserManager()).snapshot();
      if (!registry.has(selection.running.type) || !registry.has(selection.configured.type))
        throw new ConflictException('Browser provider is not registered; refusing activation');
      const previousProvider = pinBrowserProvider(registry.resolveProvider(selection.running.type).descriptor);
      const targetDescriptor = registry.resolveProvider(selection.configured.type).descriptor;
      // P7 is a preparation release: no V2 installer/attested report reader exists.
      // Never mistake a P6 `compatible` metadata state for readiness.
      if (targetDescriptor.reference.origin === 'installed-package')
        throw new ConflictException('Installed browser activation requires a trusted compatibility report and a pinned package version');
      const targetProvider = pinBrowserProvider(targetDescriptor);
      InfraBrowserSwitchService.assertSeparatedRoots(selection.running.profileBasePath, selection.configured.profileBasePath);
      await this.assertEmptyTarget(selection.configured.profileBasePath);
      await this.assertSingleNodeOwnership();
      const probe = await this.browsers.probe({
        type: selection.configured.type,
        executablePath: selection.configured.executablePath || undefined,
      });
      if (!probe.available) throw new ConflictException(`Browser executable preflight failed: ${probe.reason || 'unavailable'}`);

      // Begin this single-process admission fence BEFORE collecting active IDs or stopping engines.
      this.gate.begin(token);
      fenced = true;
      const live = this.sessions.getActiveSessionIds();
      const rows = await this.sessionRepo.find({
        select: { id: true, name: true, status: true, proxyUrl: true, assignedProxyId: true, legacyProxySecretRequired: true, proxyConfigVersion: true },
      });
      const incompatible = incompatibleBrowserSessions(rows, 'chromium-direct');
      if (incompatible.length) throw new ConflictException({ code: 'BROWSER_NETWORK_INCOMPATIBLE', sessionIds: incompatible });
      if (live.length > 500) throw new ConflictException('Too many active sessions for browser switch journal');
      const ready = rows.filter(row => live.includes(row.id) && row.status === SessionStatus.READY).map(row => row.id);
      const names = rows.map(row => row.name);
      const planned: BrowserSwitchJournal = {
        operationId: token, createdAt: new Date().toISOString(), phase: 'prepared',
        mode, previous: selection.running, target: selection.configured,
        journalVersion: 2, previousProvider, targetProvider,
        previouslyReady: ready, previouslyActive: [...live], profileNames: names,
        ...(automaticVerification ? { automaticVerification: true as const } : {}),
      };
      // Persist the exact original runtime set before any destructive drain or profile copy.
      await this.writeJournal(planned);
      for (const id of live) {
        await this.sessions.stop(id, 'DRAIN');
        attemptedStops.push(id); // stop, NEVER logout: credentials remain untouched
      }
      if (this.sessions.getActiveSessionIds().length > 0) {
        throw new ConflictException('Session drain incomplete; no profiles were copied');
      }
      await this.assertSingleNodeOwnership();
      await this.assertSourceSafe(selection.running.profileBasePath, names);
      await this.assertEmptyTarget(selection.configured.profileBasePath);
      if (mode === 'copy') await this.cloneProfiles(selection.running.profileBasePath, selection.configured.profileBasePath, names);
      else await fs.mkdir(selection.configured.profileBasePath, { recursive: true, mode: 0o700 });

      const fresh = this.browsers.getSelection();
      const freshRegistry = (this.browserManager ?? getLegacyBrowserManager()).snapshot();
      if (fresh.blockedByPluginOverride || !matchesBrowserProviderPin(freshRegistry, selection.running.type, previousProvider) ||
          !matchesBrowserProviderPin(freshRegistry, selection.configured.type, targetProvider) ||
          JSON.stringify(fresh.configured) !== JSON.stringify(selection.configured))
        throw new ConflictException('Browser selection changed during activation');
      const freshRows = await this.sessionRepo.find({ select: { id: true, proxyUrl: true, assignedProxyId: true, legacyProxySecretRequired: true, proxyConfigVersion: true } });
      const freshIncompatible = incompatibleBrowserSessions(freshRows, 'chromium-direct');
      if (freshIncompatible.length) throw new ConflictException({ code: 'BROWSER_NETWORK_INCOMPATIBLE', sessionIds: freshIncompatible });
      // This journal lives OUTSIDE both profile roots and survives container restarts.
      // Journal must be durable before a backend restart can consume the new .env.generated.
      await this.writeJournal({ ...planned, phase: 'restarting' });
      restartCommitted = true;
      this.logger.log('Browser switch drained and staged; scheduling controlled restart', {
        operationId: token, source: selection.running.type, destination: selection.configured.type,
        activeStopped: attemptedStops.length, mode,
      });
      void this.shutdown.shutdown();
      return { accepted: true, restarting: true, operationId: token, profilesCopied: mode === 'copy' ? names.length : 0 };
    } catch (error) {
      // A prepared record may already be durable even if fsync or drain failed.
      // Do not restart a partial generation; explicit rollback reconciles the record.
      throw error;
    } finally {
      // Keep the local admission gate until the process exits; otherwise HTTP requests
      // during SHUTDOWN_DELAY_MS could launch an unaccounted new browser generation.
      if (fenced && !restartCommitted) this.gate.end(token);
      this.busy = false;
      releaseMaintenance();
    }
  }

  async verify(expectedOperationId?: string): Promise<BrowserSwitchStatus> {
    if (this.busy) throw new ConflictException('Browser switch is busy');
    const releaseMaintenance = this.gate.reserveMaintenance();
    try {
    this.assertNoVersionedSwitchJournal();
    const journal = this.readJournal();
    if (!journal || (expectedOperationId !== undefined && journal.operationId !== expectedOperationId) ||
        this.getStatus().phase !== 'awaiting-verification') {
      throw new ConflictException('No activated browser switch is awaiting verification');
    }
    if (journal.automaticVerification) {
      if (this.config.get<string>('engine.type') !== 'whatsapp-web.js')
        throw new ConflictException({ code: 'WRONG_WHATSAPP_ENGINE' });
      await this.assertSingleNodeOwnership();
    }
    // A successful browser config match is not enough if the selected plugin
    // implementation/version changed during a restart or registry reload.
    if (journal.targetProvider && !matchesBrowserProviderPin(
      (this.browserManager ?? getLegacyBrowserManager()).snapshot(), journal.target.type, journal.targetProvider)) {
      throw new ConflictException('Browser provider identity changed since activation; rollback required');
    }
    // No trusted V2 runtime health verifier is connected in P7; do not claim a
    // verified WhatsApp activation just because old READY sessions recovered.
    if (journal.targetProvider?.reference.origin === 'installed-package')
      throw new ConflictException('Installed browser runtime health verification is unavailable');
    const rows = journal.previouslyReady.length
      ? await this.sessionRepo.find({ where: journal.previouslyReady.map(id => ({ id })) })
      : [];
    const actuallyReady = rows.filter(row => row.status === SessionStatus.READY && this.sessions.isActive(row.id))
      .map(row => row.id);
    if (actuallyReady.length !== journal.previouslyReady.length) {
      throw new ConflictException({ code: 'WHATSAPP_SESSIONS_NOT_RECOVERED', message: `${actuallyReady.length}/${journal.previouslyReady.length} previously-ready sessions have recovered; cannot verify activation`, ready: actuallyReady.length, expected: journal.previouslyReady.length });
    }
    if (journal.automaticVerification && journal.previouslyActive?.some(id => !this.sessions.isActive(id)))
      throw new ConflictException({ code: 'BROWSER_CAPTURED_SESSIONS_NOT_RESTORED' });
    const updated = { ...journal, phase: 'verified' as const };
    await this.writeJournal(updated);
    return { ...this.getStatus(), readyNow: actuallyReady };
    } finally { releaseMaintenance(); }
  }

  async verifyRollback(expectedOperationId?: string): Promise<BrowserSwitchStatus> {
    const release = this.gate.reserveMaintenance();
    try {
      this.assertNoVersionedSwitchJournal();
      const journal = this.readJournal();
      if (!journal || (expectedOperationId !== undefined && journal.operationId !== expectedOperationId) || journal.phase !== 'rollback-restarting') throw new ConflictException('No rollback awaiting verification');
      if (journal.automaticVerification) {
        if (this.config.get<string>('engine.type') !== 'whatsapp-web.js')
          throw new ConflictException({ code: 'WRONG_WHATSAPP_ENGINE' });
        await this.assertSingleNodeOwnership();
      }
      const running = this.browsers.getSelection().running;
      const previous = journal.previous;
      if (running.type !== previous.type || running.executablePath !== previous.executablePath ||
          path.resolve(running.profileBasePath) !== path.resolve(previous.profileBasePath) ||
          !journal.previousProvider || !matchesBrowserProviderPin(
            (this.browserManager ?? getLegacyBrowserManager()).snapshot(), previous.type, journal.previousProvider))
        throw new ConflictException('Rollback provider is not confirmed');
      const expected = journal.previouslyReady.filter(id => journal.previouslyActive?.includes(id) ?? true);
      const rows = expected.length ? await this.sessionRepo.find({ where: expected.map(id => ({ id })) }) : [];
      const ready = rows.filter(row => expected.includes(row.id) && row.status === SessionStatus.READY && this.sessions.isActive(row.id));
      if (ready.length !== expected.length) throw new ConflictException({ code: 'WHATSAPP_SESSIONS_NOT_RECOVERED', message: 'Rollback sessions have not recovered', ready: ready.length, expected: expected.length });
      if (journal.automaticVerification && journal.previouslyActive?.some(id => !this.sessions.isActive(id)))
        throw new ConflictException({ code: 'BROWSER_CAPTURED_SESSIONS_NOT_RESTORED' });
      await this.writeJournal({ ...journal, phase: 'rolled-back' });
      return this.getStatus();
    } finally { release(); }
  }

  async clearTerminal(singleNodeConfirmed: boolean) {
    if (!singleNodeConfirmed) throw new BadRequestException('Confirm single-node maintenance');
    const release = this.gate.reserveMaintenance();
    const token = randomUUID();
    let fenced = false;
    try {
      this.assertNoVersionedSwitchJournal();
      const journal = this.readJournal();
      if (!journal || !['verified', 'rolled-back'].includes(journal.phase))
        throw new ConflictException('Browser switch journal is not terminal');
      this.gate.begin(token); fenced = true;
      await this.assertSingleNodeOwnership();
      if (this.sessions.getActiveSessionIds().length || this.browsers.getSelection().pendingRestart)
        throw new ConflictException('Stop sessions and resolve staged configuration before clearing rollback pins');
      assertSafeBrowserSwitchJournalPath(this.journalPath);
      await fs.unlink(this.journalPath);
      return { cleared: true as const, operationId: journal.operationId };
    } finally { if (fenced) this.gate.end(token); release(); }
  }

  private async writePreviousConfig(previous: BrowserConfigurationView): Promise<void> {
    // Rollback does not replace the rest of .env.generated: other Infrastructure settings stay intact.
    const merged = {
      ...readGeneratedEnv(),
      BROWSER_TYPE: previous.type,
      BROWSER_EXECUTABLE_PATH: previous.executablePath,
      BROWSER_PROFILE_BASE_PATH: previous.profileBasePath,
    };
    for (const value of Object.values(merged)) {
      if (/[\r\n\0]/.test(value)) throw new BadRequestException('Unsafe value in generated environment file');
    }
    const output = [
      '# OpenWA configuration — browser settings rolled back by Infrastructure',
      ...Object.entries(merged).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`),
      '',
    ].join('\n');
    const dest = generatedEnvPath();
    const temporary = `${dest}.${randomUUID()}.tmp`;
    const fd = await fs.open(temporary, 'wx', 0o600);
    try {
      await fd.writeFile(output);
      await fd.sync();
    } finally { await fd.close(); }
    try {
      await fs.rename(temporary, dest);
      await fs.chmod(dest, 0o600);
      try {
        const parent = await fs.open(path.dirname(dest), 'r');
        try { await parent.sync(); } finally { await parent.close(); }
      } catch (error) { if (process.platform !== 'win32') throw error; }
    } catch (error) {
      await fs.rm(temporary, { force: true });
      throw error;
    }
  }

  async rollback(singleNodeConfirmed: boolean): Promise<{
    accepted: true; restarting: boolean; operationId: string;
  }> {
    if (this.busy) throw new ConflictException('Browser switch operation already running');
    this.assertNoVersionedSwitchJournal();
    if (!singleNodeConfirmed) throw new BadRequestException('Confirm the deployment is in single-node maintenance mode');
    const releaseMaintenance = this.gate.reserveMaintenance();
    this.busy = true;
    const token = randomUUID();
    let fenced = false;
    let restartCommitted = false;
    try {
      const journal = this.readJournal();
      if (!journal || !['prepared', 'restarting', 'awaiting-verification', 'verified', 'rollback-prepared'].includes(this.getStatus().phase)) {
        throw new ConflictException('No browser switch can be rolled back');
      }
      this.assertUnpinned();
      if (this.browsers.getSelection().blockedByPluginOverride) {
        throw new ConflictException('WhatsApp engine plugin overrides browser settings; remove override before rollback');
      }
      await this.assertSingleNodeOwnership();
      if (!journal.previousProvider || !journal.targetProvider)
        throw new ConflictException('Historical unpinned switch requires manual recovery before rollback');
      if (!matchesBrowserProviderPin(
        (this.browserManager ?? getLegacyBrowserManager()).snapshot(), journal.previous.type, journal.previousProvider)) {
        throw new ConflictException('Previous browser provider version is unavailable; manual rollback required');
      }
      const probe = await this.browsers.probe({ type: journal.previous.type,
        executablePath: journal.previous.executablePath || undefined });
      if (!probe.available) throw new ConflictException('Rollback executable preflight failed');
      await InfraBrowserSwitchService.verifyNoSymlinks(journal.previous.profileBasePath);
      // Original profiles were left untouched, so rollback does not copy target data over originals.
      const originalManager = new BrowserProfileManager(journal.previous.profileBasePath, [], this.browserManager ?? getLegacyBrowserManager());
      for (const name of journal.profileNames) {
        if (!/^[a-zA-Z0-9-]{1,50}$/.test(name)) throw new ConflictException('Corrupted browser switch journal profile list');
        const original = originalManager.getProfilePath(name);
        try {
          const info = await fs.lstat(original);
          if (!info.isDirectory() || info.isSymbolicLink()) {
            throw new ConflictException(`Unsafe original browser profile for rollback: ${name}`);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT' && journal.previouslyReady.length === 0) continue;
          throw new ConflictException(`Original browser profile unavailable for rollback: ${name}`);
        }
      }
      this.gate.begin(token);
      fenced = true;
      const live = this.sessions.getActiveSessionIds();
      const rows = await this.sessionRepo.find({ select: { id: true, proxyUrl: true, assignedProxyId: true, legacyProxySecretRequired: true, proxyConfigVersion: true } });
      const incompatible = incompatibleBrowserSessions(rows, 'chromium-direct');
      if (incompatible.length) throw new ConflictException({ code: 'BROWSER_NETWORK_INCOMPATIBLE', sessionIds: incompatible });
      if (live.length > 500) throw new ConflictException('Too many active sessions for browser switch journal');
      const restore = browserRollbackRestoreIds(journal.phase, journal.previouslyActive, live);
      if (restore.length > 500) throw new ConflictException('Too many active sessions for browser switch journal');
      const planned: BrowserSwitchJournal = { ...journal, phase: 'rollback-prepared', previouslyActive: restore };
      await this.writeJournal(planned);
      for (const id of live) {
        await this.sessions.stop(id, 'DRAIN');
      }
      if (this.sessions.getActiveSessionIds().length) throw new ConflictException('Session drain incomplete; rollback not committed');
      await this.assertSingleNodeOwnership();
      await this.assertSourceSafe(journal.previous.profileBasePath, journal.profileNames);
      const latestRows = await this.sessionRepo.find({ select: { id: true, proxyUrl: true, assignedProxyId: true, legacyProxySecretRequired: true, proxyConfigVersion: true } });
      const latestIncompatible = incompatibleBrowserSessions(latestRows, 'chromium-direct');
      if (latestIncompatible.length) throw new ConflictException({ code: 'BROWSER_NETWORK_INCOMPATIBLE', sessionIds: latestIncompatible });
      // rollback-prepared blocks runtime admission until both writes complete.
      await this.writePreviousConfig(journal.previous);
      await this.writeJournal({ ...planned, phase: 'rollback-restarting' });
      restartCommitted = true;
      // Even a cancellation before the first reboot needs another boot to restore drained sessions.
      void this.shutdown.shutdown();
      return { accepted: true, restarting: true, operationId: journal.operationId };
    } catch (error) {
      // Keep any durable rollback-prepared record for explicit retry; never
      // start sessions against a potentially half-committed configuration.
      throw error;
    } finally {
      if (fenced && !restartCommitted) this.gate.end(token);
      this.busy = false;
      releaseMaintenance();
    }
  }
}
