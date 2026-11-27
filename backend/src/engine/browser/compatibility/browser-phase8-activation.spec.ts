import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserSwitchGate } from '../browser-switch-gate';
import { incompatibleBrowserSessions } from './browser-switch-network';
import { browserSwitchRestoreIds } from './browser-switch-restore';
import { BrowserV2SwitchJournalStore, parseBrowserV2SwitchJournal } from './browser-v2-switch-journal';

const id = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const previous = { reference: { origin: 'built-in', providerId: 'brave', version: 'built-in' },
  runtimeKind: 'chromium-direct', profileKind: 'chromium-user-data-dir' } as const;
const target = { reference: { origin: 'installed-package', providerId: 'obscura', version: '1.0.0', artifactSha256: 'a'.repeat(64) },
  runtimeKind: 'managed-cdp', profileKind: 'isolated-volume', compatibilityReportSha256: 'b'.repeat(64) } as const;

describe('Phase 8 shared maintenance and recovery', () => {
  it('serializes maintenance before drain and rejects new maintenance after commit', () => {
    const gate = new BrowserSwitchGate();
    const release = gate.reserveMaintenance();
    assert.equal(gate.switching, true);
    assert.throws(() => gate.reserveMaintenance());
    const done = gate.reserveStart();
    assert.throws(() => gate.begin('x'));
    done(); gate.begin('x'); release(); release();
    assert.throws(() => gate.reserveMaintenance());
    gate.end('x'); const next = gate.reserveMaintenance(); next();
  });
  it('checks all stored network routes without returning secrets', () => {
    const rows = [{ id: 'direct', proxyUrl: null }, { id: 'http', proxyUrl: 'http://user:secret@host:8080' },
      { id: 'socks', proxyUrl: 'socks5://user:secret@host:1080' }, { id: 'invalid', proxyUrl: '' }];
    assert.deepEqual(incompatibleBrowserSessions(rows, 'managed-cdp'), ['http', 'socks', 'invalid']);
    assert.deepEqual(incompatibleBrowserSessions(rows, 'chromium-direct'), ['socks', 'invalid']);
  });
  it('reads captured direct restore IDs, leaves ordinary boot unchanged and fails closed on invalid capture', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phase8-direct-'));
    try {
      assert.equal(browserSwitchRestoreIds(root), null);
      const filename = path.join(root, '.browser-switch.json');
      const journal = { operationId: 'direct', phase: 'restarting', previous: {}, target: {}, previouslyActive: [id] };
      fs.writeFileSync(filename, JSON.stringify(journal));
      assert.deepEqual([...browserSwitchRestoreIds(root)!], [id]);
      fs.writeFileSync(filename, JSON.stringify({ ...journal, previouslyActive: [id, id] }));
      assert.throws(() => browserSwitchRestoreIds(root));
      fs.writeFileSync(filename, JSON.stringify({ ...journal, previouslyActive: undefined }));
      assert.equal(browserSwitchRestoreIds(root)!.size, 0);
      fs.writeFileSync(filename, JSON.stringify({ ...journal, phase: 'verified' }));
      assert.equal(browserSwitchRestoreIds(root), null);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('persists managed restore IDs and updates them on rollback with revision fencing', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phase8-managed-'));
    try {
      const store = new BrowserV2SwitchJournalStore(path.join(root, '.browser-v2-switch.json'));
      const initial = await store.prepare({ previousProvider: previous, targetProvider: target,
        previouslyReady: [id], previouslyActive: [id] }, async () => {});
      assert.equal(browserSwitchRestoreIds(root)!.size, 0);
      assert.throws(() => parseBrowserV2SwitchJournal({ ...initial, previouslyActive: [id, id] }));
      const restarting = await store.transition(initial.operationId, 0, 'restarting', async () => {});
      await assert.rejects(store.transition(initial.operationId, 0, 'rollback-restarting', async () => {}, []));
      await store.transition(initial.operationId, restarting.revision, 'rollback-restarting', async () => {}, []);
      assert.equal(browserSwitchRestoreIds(root)!.size, 0);
      fs.writeFileSync(path.join(root, '.browser-switch.json'), '{}');
      assert.throws(() => browserSwitchRestoreIds(root), /CONFLICT/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
