import { strict as assert } from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserSwitchGate } from '../../engine/browser/browser-switch-gate';
import { InfraBrowserSwitchService } from './infra-browser-switch.service';

const descriptor = (type: string) => ({ reference: { providerId: type, origin: 'built-in', version: 'built-in' },
  runtimeKind: 'chromium-direct', profileKind: 'chromium-user-data-dir' });
async function withFixture(work: (fixture: {
  service: InfraBrowserSwitchService; gate: BrowserSwitchGate; root: string;
  setProxy: (value: string | null) => void; setRunning: (type: 'brave' | 'chromium') => void;
  stops: () => number; shutdowns: () => number;
}) => Promise<void>) {
  const cwd = process.cwd(); const root = await fs.mkdtemp(path.join(os.tmpdir(), 'phase8-direct-service-'));
  const old = path.join(root, 'old'); const target = path.join(root, 'new');
  await fs.mkdir(old); process.chdir(root);
  try {
    const gate = new BrowserSwitchGate(); let stopCount = 0; let shutdownCount = 0;
    let running = { type: 'brave', executablePath: '', profileBasePath: old };
    const configured = { type: 'chromium', executablePath: '', profileBasePath: target };
    let proxy: string | null = null;
    const service = new InfraBrowserSwitchService({ getSelection: () => ({ running, configured,
      pendingRestart: running.type !== configured.type, blockedByPluginOverride: false }), probe: async () => ({ available: true }) } as never,
      { getActiveSessionIds: () => [], isActive: () => false, stop: async () => { stopCount++; } } as never,
      { nodeId: 'local' } as never, gate, { shutdown: () => { shutdownCount++; } } as never,
      { get: () => 'whatsapp-web.js' } as never, { find: async () => proxy === null ? [] : [{ id: 'stopped', name: 'stopped', proxyUrl: proxy }] } as never,
      { snapshot: () => ({ has: () => true, resolveProvider: (type: string) => ({ descriptor: descriptor(type) }) }) } as never);
    await work({ service, gate, root, setProxy: value => { proxy = value; }, setRunning: type => {
      running = type === 'brave' ? { type, executablePath: '', profileBasePath: old } : configured;
    }, stops: () => stopCount, shutdowns: () => shutdownCount });
  } finally { process.chdir(cwd); await fs.rm(root, { recursive: true, force: true }); }
}
describe('Phase 8 direct activation', () => {
  it('refuses incompatible network settings even when all sessions are stopped', async () => {
    await withFixture(async f => {
      f.setProxy('socks5://name:secret@host:1080');
      await assert.rejects(f.service.activate('fresh', true));
      assert.equal(f.stops(), 0); assert.equal(f.shutdowns(), 0); assert.equal(f.gate.draining, false);
    });
  });
  it('requires explicit rollback verification after reboot rather than reporting completion at config match', async () => {
    await withFixture(async f => {
      const activated = await f.service.activate('fresh', true);
      f.gate.end(activated.operationId); f.setRunning('chromium');
      await f.service.verify();
      await f.service.rollback(true);
      // Simulate new process: the rollback drain uses a distinct private gate token.
      const gate = new BrowserSwitchGate();
      Object.defineProperty(f.service, 'gate', { value: gate });
      f.setRunning('brave');
      assert.equal(f.service.getStatus().phase, 'rollback-restarting');
      assert.equal((await f.service.verifyRollback()).phase, 'rolled-back');
    });
  });
});
