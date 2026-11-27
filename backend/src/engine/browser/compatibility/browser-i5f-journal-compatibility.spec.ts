import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserV2SwitchJournalStore, parseBrowserV2SwitchJournal } from './browser-v2-switch-journal';

const previousProvider = { reference: { providerId: 'brave', version: 'built-in', origin: 'built-in' },
  runtimeKind: 'chromium-direct', profileKind: 'chromium-user-data-dir' } as const;
const targetProvider = { reference: { providerId: 'obscura', version: '1.2.3', origin: 'installed-package',
  artifactSha256: 'a'.repeat(64) }, runtimeKind: 'managed-cdp', profileKind: 'isolated-volume',
  compatibilityReportSha256: 'b'.repeat(64) } as const;
const sample = () => ({ journalVersion: 3, operationId: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  createdAt: new Date().toISOString(), phase: 'prepared', revision: 0,
  previousProvider, targetProvider, profilePolicy: 'fresh-isolated', featureWarningCodes: ['INDEXEDDB_NOT_PERSISTENT'] });

describe('I5f recovery journal schema compatibility', () => {
  it('reads pre-I5f journals without READY snapshots for protected manual recovery', () => {
    const parsed = parseBrowserV2SwitchJournal(sample());
    expect(parsed.previouslyReady).toBeUndefined();
    expect(parsed.targetProvider.compatibilityReportSha256).toBe('b'.repeat(64));
  });

  it('records bounded READY snapshots without weakening warning-only compatibility', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openwa-i5f-journal-'));
    try {
      const journal = new BrowserV2SwitchJournalStore(path.join(root, '.browser-v2-switch.json'));
      const ready = ['cccccccc-cccc-4ccc-8ccc-cccccccccccc'];
      const prepared = await journal.prepare({ previousProvider, targetProvider,
        previouslyReady: ready, featureWarningCodes: ['INDEXEDDB_NOT_PERSISTENT'] }, async () => {});
      expect(prepared.previouslyReady).toEqual(ready);
      expect(journal.read()?.previouslyReady).toEqual(ready);
      expect(journal.read()?.featureWarningCodes).toContain('INDEXEDDB_NOT_PERSISTENT');
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

  it('rejects duplicate, invalid, or oversized READY snapshots', () => {
    const id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    expect(() => parseBrowserV2SwitchJournal({ ...sample(), previouslyReady: [id, id] })).toThrow();
    expect(() => parseBrowserV2SwitchJournal({ ...sample(), previouslyReady: ['bogus'] })).toThrow();
    expect(() => parseBrowserV2SwitchJournal({ ...sample(), previouslyReady: Array(501).fill(id) })).toThrow();
    expect(() => parseBrowserV2SwitchJournal({ ...sample(), arbitrary: true })).toThrow();
  });
});
