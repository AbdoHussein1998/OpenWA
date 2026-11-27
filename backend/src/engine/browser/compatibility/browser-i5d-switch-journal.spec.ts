import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserV2SwitchJournalStore, parseBrowserV2SwitchJournal } from './browser-v2-switch-journal';
import { readRollbackProtectedPackages } from '../package-store/browser-package-switch-retention';
import { FilesystemBrowserPackageStore } from '../package-store/browser-package-store';

const BRAVE = { reference: { providerId: 'brave', version: 'built-in', origin: 'built-in' },
  runtimeKind: 'chromium-direct', profileKind: 'chromium-user-data-dir' } as const;
const OBSCURA = { reference: { providerId: 'obscura', version: '0.2.7', origin: 'installed-package',
  artifactSha256: 'a'.repeat(64) }, runtimeKind: 'managed-cdp', profileKind: 'isolated-volume',
  compatibilityReportSha256: 'b'.repeat(64) } as const;

describe('I5d exact-version V2 recovery journal', () => {
  let root: string;
  let journal: BrowserV2SwitchJournalStore;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'openwa-i5d-journal-'));
    await fs.mkdir(path.join(root, 'data'));
    journal = new BrowserV2SwitchJournalStore(path.join(root, 'data', '.browser-v2-switch.json'));
  });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

  it('records exact digest and compatibility evidence; feature warnings are advisory', async () => {
    const stage = await journal.prepare({ previousProvider: BRAVE, targetProvider: OBSCURA,
      featureWarningCodes: ['INDEXEDDB_PERSISTENCE_UNAVAILABLE'] }, async () => undefined);
    expect(stage.phase).toBe('prepared');
    expect(stage.targetProvider.reference.artifactSha256).toBe(OBSCURA.reference.artifactSha256);
    expect(stage.featureWarningCodes).toContain('INDEXEDDB_PERSISTENCE_UNAVAILABLE');
    expect(journal.read()?.targetProvider.compatibilityReportSha256).toBe('b'.repeat(64));
    await expect(journal.prepare({ previousProvider: BRAVE, targetProvider: OBSCURA }, async () => undefined))
      .rejects.toThrow('V2_SWITCH_JOURNAL_ALREADY_EXISTS');
  });

  it('rejects missing or invalid exact-version report pins before any disk publication', async () => {
    await expect(journal.prepare({ previousProvider: BRAVE, targetProvider: {
      ...OBSCURA, compatibilityReportSha256: undefined,
    } as never }, async () => undefined)).rejects.toThrow('V2_SWITCH_PROVIDER_PIN_INVALID');
    expect(journal.read()).toBeNull();
    await expect(journal.prepare({ previousProvider: BRAVE, targetProvider: OBSCURA },
      async () => { throw new Error('UNTRUSTED_REPORT'); })).rejects.toThrow('UNTRUSTED_REPORT');
    expect(journal.read()).toBeNull();
  });

  it('enforces phase progression and revision fencing', async () => {
    const plan = await journal.prepare({ previousProvider: BRAVE, targetProvider: OBSCURA }, async () => undefined);
    await expect(journal.transition(plan.operationId, 0, 'verified', async () => undefined))
      .rejects.toThrow('V2_SWITCH_INVALID_TRANSITION');
    const restarting = await journal.transition(plan.operationId, 0, 'restarting', async () => undefined);
    expect(restarting.revision).toBe(1);
    await expect(journal.transition(plan.operationId, 0, 'awaiting-verification', async () => undefined))
      .rejects.toThrow('V2_SWITCH_STALE_GENERATION');
    const verifying = await journal.transition(plan.operationId, 1, 'awaiting-verification', async () => undefined);
    expect(verifying.phase).toBe('awaiting-verification');
    await journal.transition(plan.operationId, 2, 'verified', async () => undefined);
    await journal.clearTerminal(plan.operationId, async () => undefined);
    expect(journal.read()).toBeNull();
  });

  it('protects package deletion while either V1 or V2 recovery journal holds the version', async () => {
    const oldCwd = process.cwd();
    try {
      process.chdir(root);
      const store = new FilesystemBrowserPackageStore({ root: path.join(root, 'packages') });
      const ref = (await store.reserveInstall({ providerId: 'obscura', version: '0.2.7',
        artifactSha256: OBSCURA.reference.artifactSha256, runtimeKind: 'managed-cdp',
        profileKind: 'isolated-volume' })).reference;
      await store.advanceInstall(ref, 'validated');
      await store.advanceInstall(ref, 'staged');
      const dir = store.paths.artifact('obscura', '0.2.7');
      await fs.mkdir(dir, { recursive: true });
      await store.commitInstalled(ref, { verifiedArtifactSha256: ref.artifactSha256, installDirectory: dir });
      await journal.prepare({ previousProvider: BRAVE, targetProvider: OBSCURA }, async () => undefined);
      expect(readRollbackProtectedPackages()).toHaveLength(1);
      await expect(store.disableVersion(ref)).rejects.toThrow('referenced by a switch');
      await expect(store.requestRemoval(ref)).rejects.toThrow('referenced by a switch');
    } finally { process.chdir(oldCwd); }
  });

  it('fails closed for corrupted, oversized or symlinked versioned journals', async () => {
    const p = journal.filename;
    await fs.writeFile(p, '{ broken');
    expect(() => journal.read()).toThrow();
    await fs.writeFile(p, 'x'.repeat(65 * 1024));
    expect(() => journal.read()).toThrow();
    await fs.unlink(p);
    const other = path.join(root, 'victim.json');
    await fs.writeFile(other, '{}');
    await fs.symlink(other, p);
    expect(() => journal.read()).toThrow();
  });

  it('rejects unsupported container CDP and malformed digest pins', () => {
    const record = { journalVersion: 3, operationId: '00000000-0000-4000-8000-000000000000',
      createdAt: new Date().toISOString(), phase: 'prepared', revision: 0,
      previousProvider: BRAVE, targetProvider: OBSCURA, profilePolicy: 'fresh-isolated', featureWarningCodes: [] };
    expect(() => parseBrowserV2SwitchJournal({ ...record,
      targetProvider: { ...OBSCURA, runtimeKind: 'container-cdp' } })).toThrow('V2_SWITCH_PROVIDER_PIN_INVALID');
    expect(() => parseBrowserV2SwitchJournal({ ...record,
      targetProvider: { ...OBSCURA, reference: { ...OBSCURA.reference, artifactSha256: 'ab' } } }))
      .toThrow();
  });

  it('never advances after a rejected trust callback', async () => {
    const current = await journal.prepare({ previousProvider: BRAVE, targetProvider: OBSCURA }, async () => undefined);
    await expect(journal.transition(current.operationId, 0, 'restarting',
      async () => { throw new Error('DRAIN_GATE_BUSY'); })).rejects.toThrow('DRAIN_GATE_BUSY');
    expect(journal.read()?.phase).toBe('prepared');
  });
});
