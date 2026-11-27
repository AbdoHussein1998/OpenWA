import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserSwitchGate } from '../browser-switch-gate';
import { assertBrowserSwitchAdmissionAllowed, assertBrowserSwitchRuntimeAllowed, browserSwitchRestoreIds } from './browser-switch-restore';
import { BrowserV2SwitchJournalStore, parseBrowserV2SwitchJournal } from './browser-v2-switch-journal';
import { readRollbackProtectedPackages } from '../package-store/browser-package-switch-retention';

const id = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const previous = { reference: { origin: 'built-in', providerId: 'brave', version: 'built-in' },
  runtimeKind: 'chromium-direct', profileKind: 'chromium-user-data-dir' } as const;
const target = { reference: { origin: 'installed-package', providerId: 'obscura', version: '1.0.0', artifactSha256: 'a'.repeat(64) },
  runtimeKind: 'managed-cdp', profileKind: 'isolated-volume', compatibilityReportSha256: 'b'.repeat(64) } as const;
const chromium = { ...previous, reference: { ...previous.reference, providerId: 'chromium' } };
const oldConfig = { type: 'brave', executablePath: '', profileBasePath: './old' };
const newConfig = { type: 'chromium', executablePath: '', profileBasePath: './new' };
const registry = { has: () => true, resolveProvider: (type: string) => ({ descriptor: type === 'brave' ? previous : chromium }) } as never;
function directRecord(phase: string) {
  return { operationId: id, phase, previous: oldConfig, target: newConfig, previouslyActive: [id],
    journalVersion: 2, previousProvider: previous, targetProvider: chromium };
}

describe('Completion Phase 4 durable recovery barrier', () => {
  it('blocks starts after an interrupted direct drain and keeps original restore IDs on disk', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phase4-direct-'));
    const cwd = process.cwd();
    try {
      process.chdir(root); fs.mkdirSync('data');
      const file = path.join(root, 'data', '.browser-switch.json');
      fs.writeFileSync(file, JSON.stringify(directRecord('prepared')));
      assert.equal(browserSwitchRestoreIds()!.size, 0);
      assert.throws(() => new BrowserSwitchGate().reserveStart());
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).previouslyActive, [id]);
      fs.writeFileSync(file, JSON.stringify(directRecord('rollback-prepared')));
      assert.throws(() => assertBrowserSwitchAdmissionAllowed());
      fs.writeFileSync(file, JSON.stringify(directRecord('rollback-restarting')));
      assert.deepEqual([...browserSwitchRestoreIds()!], [id]);
      assert.doesNotThrow(() => new BrowserSwitchGate().reserveStart());
    } finally { process.chdir(cwd); fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('requires the exact loaded direct configuration and provider before pending runtime preparation', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phase4-config-'));
    try {
      const file = path.join(root, '.browser-switch.json');
      fs.writeFileSync(file, JSON.stringify(directRecord('restarting')));
      assert.throws(() => assertBrowserSwitchRuntimeAllowed(oldConfig, registry, undefined, root), /CONFIGURATION_MISMATCH/);
      assert.throws(() => assertBrowserSwitchRuntimeAllowed({ ...newConfig, profileBasePath: './wrong' }, registry, undefined, root));
      assert.throws(() => assertBrowserSwitchRuntimeAllowed({ ...newConfig, executablePath: '/wrong' }, registry, undefined, root));
      assert.doesNotThrow(() => assertBrowserSwitchRuntimeAllowed(newConfig, registry, undefined, root));
      fs.writeFileSync(file, JSON.stringify({ ...directRecord('restarting'), targetProvider: previous }));
      assert.throws(() => assertBrowserSwitchRuntimeAllowed(newConfig, registry, undefined, root), /PROVIDER_MISMATCH/);
      fs.writeFileSync(file, JSON.stringify(directRecord('rollback-restarting')));
      assert.doesNotThrow(() => assertBrowserSwitchRuntimeAllowed(oldConfig, registry, undefined, root));
      assert.throws(() => assertBrowserSwitchRuntimeAllowed(newConfig, registry, undefined, root));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('retains managed packages and session IDs through failed rollback and retry', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phase4-managed-'));
    try {
      const store = new BrowserV2SwitchJournalStore(path.join(root, '.browser-v2-switch.json'));
      const prepared = await store.prepare({ previousProvider: previous, targetProvider: target, previouslyActive: [id], previouslyReady: [id] }, async () => {});
      assert.throws(() => assertBrowserSwitchAdmissionAllowed(root));
      assert.equal(browserSwitchRestoreIds(root)!.size, 0);
      const plan = await store.transition(prepared.operationId, 0, 'rollback-prepared', async () => {}, [id]);
      assert.equal(readRollbackProtectedPackages(path.join(root, '.browser-switch.json'))[0].artifactSha256, target.reference.artifactSha256);
      await assert.rejects(store.transition(plan.operationId, plan.revision, 'rollback-restarting', async () => { throw new Error('stop failed'); }));
      assert.equal(store.read()!.phase, 'rollback-prepared');
      assert.throws(() => assertBrowserSwitchAdmissionAllowed(root));
      assert.deepEqual(store.read()!.previouslyActive, [id]);
      await store.transition(plan.operationId, plan.revision, 'rollback-restarting', async () => {}, [id]);
      assert.deepEqual([...browserSwitchRestoreIds(root)!], [id]);
      assert.throws(() => assertBrowserSwitchRuntimeAllowed(oldConfig, registry, target.reference, root));
      assert.doesNotThrow(() => assertBrowserSwitchRuntimeAllowed(oldConfig, registry, undefined, root));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('rejects a stale cached managed binding or direct fallback after target commit', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phase4-binding-'));
    try {
      const store = new BrowserV2SwitchJournalStore(path.join(root, '.browser-v2-switch.json'));
      const prepared = await store.prepare({ previousProvider: previous, targetProvider: target }, async () => {});
      await store.transition(prepared.operationId, 0, 'restarting', async () => {});
      assert.throws(() => assertBrowserSwitchRuntimeAllowed(oldConfig, registry, undefined, root));
      assert.throws(() => assertBrowserSwitchRuntimeAllowed(oldConfig, registry, { ...target.reference, artifactSha256: 'c'.repeat(64) }, root));
      assert.doesNotThrow(() => assertBrowserSwitchRuntimeAllowed(oldConfig, registry, target.reference, root));
      assert.throws(() => parseBrowserV2SwitchJournal({ ...prepared, phase: 'constructor' }));
      fs.writeFileSync(path.join(root, '.browser-switch.json'), JSON.stringify(directRecord('verified')));
      assert.throws(() => assertBrowserSwitchAdmissionAllowed(root), /CONFLICT/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
