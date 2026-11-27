import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserV2SwitchJournalStore, parseBrowserV2SwitchJournal } from './browser-v2-switch-journal';
import { browserRollbackRestoreIds, browserSwitchRestoreIds } from './browser-switch-restore';

const id = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const previous = { reference: { origin: 'built-in', providerId: 'brave', version: 'built-in' },
  runtimeKind: 'chromium-direct', profileKind: 'chromium-user-data-dir' } as const;
const target = { reference: { origin: 'installed-package', providerId: 'obscura', version: '1.0.0', artifactSha256: 'a'.repeat(64) },
  runtimeKind: 'managed-cdp', profileKind: 'isolated-volume', compatibilityReportSha256: 'b'.repeat(64) } as const;

describe('Automatic switch restart intent on disk', () => {
  it('preserves the opt-in flag through revision transitions and a new store instance', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'automatic-managed-'));
    try {
      const file = path.join(root, '.browser-v2-switch.json');
      const store = new BrowserV2SwitchJournalStore(file);
      const plan = await store.prepare({ previousProvider: previous, targetProvider: target,
        previouslyReady: [], previouslyActive: [id], automaticVerification: true }, async () => {});
      assert.equal(browserSwitchRestoreIds(root, true)?.size, 0);
      const restarted = await store.transition(plan.operationId, 0, 'restarting', async () => {});
      assert.equal(new BrowserV2SwitchJournalStore(file).read()?.automaticVerification, true);
      assert.deepEqual([...browserSwitchRestoreIds(root, true)!], [id]);
      assert.throws(() => parseBrowserV2SwitchJournal({ ...restarted, automaticVerification: false }));
      assert.throws(() => parseBrowserV2SwitchJournal({ ...restarted, previouslyActive: undefined }));
      await store.transition(plan.operationId, 1, 'awaiting-verification', async () => {});
      await store.transition(plan.operationId, 2, 'verified', async () => {});
      assert.equal(browserSwitchRestoreIds(root, true), null);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('keeps historical/manual journals out of forced restore', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'automatic-legacy-'));
    try {
      const store = new BrowserV2SwitchJournalStore(path.join(root, '.browser-v2-switch.json'));
      const plan = await store.prepare({ previousProvider: previous, targetProvider: target,
        previouslyReady: [], previouslyActive: [id] }, async () => {});
      await store.transition(plan.operationId, 0, 'restarting', async () => {});
      assert.equal(browserSwitchRestoreIds(root, true), null);
      assert.deepEqual([...browserSwitchRestoreIds(root)!], [id]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('distinguishes incomplete direct intent, exact capture and old journals', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'automatic-direct-'));
    try {
      const file = path.join(root, '.browser-switch.json');
      const journal = { operationId: 'direct', phase: 'prepared', previous: {}, target: {}, journalVersion: 2,
        previouslyReady: [], previouslyActive: [id], automaticVerification: true };
      fs.writeFileSync(file, JSON.stringify(journal));
      assert.equal(browserSwitchRestoreIds(root, true)?.size, 0);
      fs.writeFileSync(file, JSON.stringify({ ...journal, phase: 'restarting' }));
      assert.deepEqual([...browserSwitchRestoreIds(root, true)!], [id]);
      fs.writeFileSync(file, JSON.stringify({ ...journal, phase: 'restarting', automaticVerification: undefined }));
      assert.equal(browserSwitchRestoreIds(root, true), null);
      fs.writeFileSync(file, JSON.stringify({ ...journal, automaticVerification: 'true' }));
      assert.throws(() => browserSwitchRestoreIds(root, true));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('Rollback restoration intent', () => {
  it('restores captured sessions lost on the target and deduplicates surviving sessions', () => {
    assert.deepEqual(browserRollbackRestoreIds('restarting', ['a', 'b'], ['b', 'c']), ['a', 'b', 'c']);
    assert.deepEqual(browserRollbackRestoreIds('awaiting-verification', ['a'], []), ['a']);
    assert.deepEqual(browserRollbackRestoreIds('rollback-prepared', ['a'], ['a']), ['a']);
    assert.deepEqual(browserRollbackRestoreIds('verified', ['a'], ['b']), ['b']);
  });
});
