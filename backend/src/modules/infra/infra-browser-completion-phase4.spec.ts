import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserSwitchGate } from '../../engine/browser/browser-switch-gate';
import { BrowserV2SwitchJournalStore } from '../../engine/browser/compatibility/browser-v2-switch-journal';
import { InfraBrowserSwitchService } from './infra-browser-switch.service';
import { InfraBrowserV2ActivationService } from './infra-browser-v2-activation.service';
import { SessionStatus } from '../session/entities/session.entity';

jest.mock('archiver', () => ({ default: jest.fn() }));

const id = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const brave = { reference: { origin: 'built-in', providerId: 'brave', version: 'built-in' },
  runtimeKind: 'chromium-direct', profileKind: 'chromium-user-data-dir' } as const;
const chromium = { ...brave, reference: { ...brave.reference, providerId: 'chromium' } };
const target = { origin: 'installed-package', providerId: 'obscura', version: '1.0.0', artifactSha256: 'a'.repeat(64) } as const;
const record = { reference: target, revision: 1, state: 'compatible', runtimeKind: 'managed-cdp',
  profileKind: 'isolated-volume', compatibility: { reportSha256: 'b'.repeat(64) } };

function fixture(root: string) {
  const running = { type: 'brave', executablePath: '', profileBasePath: path.join(root, 'old') };
  const configured = { type: 'chromium', executablePath: '', profileBasePath: path.join(root, 'new') };
  const browsers = { getSelection: () => ({ running, configured, pendingRestart: true, blockedByPluginOverride: false }),
    probe: async () => ({ available: true }) };
  const registry = { snapshot: () => ({ has: () => true, resolveProvider: (type: string) => ({ descriptor: type === 'brave' ? brave : chromium }),
    resolveReference: () => ({ revision: 1, packageState: 'compatible' }) }) };
  const repo = { find: async () => [{ id, name: 'account-a', status: SessionStatus.READY, proxyUrl: null, nodeId: null, leaseExpiresAt: null }] };
  const config = { get: () => 'whatsapp-web.js' };
  const ownership = { nodeId: 'only-node' };
  return { running, configured, browsers, registry, repo, config, ownership };
}

describe('Completion Phase 4 switch orchestration', () => {
  it('writes direct intent before stop, refuses a partial drain, and retains captured IDs on rollback retry', async () => {
    const cwd = process.cwd(); const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phase4-drain-'));
    try {
      process.chdir(root);
      const f = fixture(root); fs.mkdirSync(path.join(f.running.profileBasePath, 'account-a'), { recursive: true });
      let active = [id]; let shutdown = 0; let restart = 0;
      const filename = path.join(root, 'data', '.browser-switch.json');
      const gate = new BrowserSwitchGate();
      const sessions = { getActiveSessionIds: () => [...active], stop: async () => {
        const saved = JSON.parse(fs.readFileSync(filename, 'utf8'));
        assert.equal(saved.phase, 'prepared'); assert.deepEqual(saved.previouslyActive, [id]);
        active = []; throw new Error('stop interrupted');
      }, start: async () => { restart++; }, isActive: () => false };
      const service = new InfraBrowserSwitchService(f.browsers as never, sessions as never, f.ownership as never,
        gate, { shutdown: () => { shutdown++; } } as never, f.config as never, f.repo as never, f.registry as never);
      await assert.rejects(service.activate('fresh', true), /stop interrupted/);
      assert.equal(service.getStatus().phase, 'prepared');
      assert.equal(shutdown, 0); assert.equal(restart, 0);
      assert.throws(() => gate.reserveStart());
      // No real process/profile owner exists in this fixture. Simulate failed verification
      // after rollback intent is durable rather than inspecting the host's processes.
      const hooks = service as unknown as { assertSourceSafe: () => Promise<void> };
      hooks.assertSourceSafe = async () => { throw new Error('verification interrupted'); };
      await assert.rejects(service.rollback(true), /verification interrupted/);
      const saved = JSON.parse(fs.readFileSync(filename, 'utf8'));
      assert.equal(saved.phase, 'rollback-prepared'); assert.deepEqual(saved.previouslyActive, [id]);
      hooks.assertSourceSafe = async () => {};
      await service.rollback(true);
      const final = JSON.parse(fs.readFileSync(filename, 'utf8'));
      assert.equal(final.phase, 'rollback-restarting'); assert.deepEqual(final.previouslyActive, [id]);
      assert.match(fs.readFileSync(path.join(root, 'data', '.env.generated'), 'utf8'), /BROWSER_TYPE=brave/);
      assert.equal(shutdown, 1);
    } finally { process.chdir(cwd); fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('writes managed intent before stop and rolls back an interrupted activation without losing the session set', async () => {
    const cwd = process.cwd(); const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phase4-managed-drain-'));
    try {
      process.chdir(root);
      const f = fixture(root); const gate = new BrowserSwitchGate(); const journal = new BrowserV2SwitchJournalStore();
      let active = [id]; let shutdown = 0;
      const sessions = { getActiveSessionIds: () => [...active], stop: async () => {
        assert.equal(journal.read()?.phase, 'prepared'); assert.deepEqual(journal.read()?.previouslyActive, [id]);
        active = []; throw new Error('managed stop interrupted');
      }, start: async () => { throw new Error('Unexpected automatic restart'); } };
      const service = new InfraBrowserV2ActivationService(f.config as never,
        { getSelection: () => ({ running: f.running, pendingRestart: false, blockedByPluginOverride: false }) } as never,
        { getStatus: () => ({ phase: 'idle' }) } as never, f.registry as never, sessions as never, f.ownership as never, gate,
        { shutdown: () => { shutdown++; } } as never, f.repo as never,
        { get: async () => record, getActiveReference: async () => null } as never,
        { getLaunchContract: async () => ({ kind: 'legacy-chromium-v2' }), inspect: async () => ({ runnableOnHost: true, entrypointPath: '/fixture' }) } as never,
        { getStatus: () => ({ initialized: true, ready: true, reference: null }) } as never,
        { view: async () => ({ status: 'ready', securityReadiness: true, trustedReportAvailable: true, warnings: [] }) } as never);
      // This test isolates journal/drain ordering, not the platform admission policy.
      (service as unknown as { assertEnabled: () => void }).assertEnabled = () => {};
      await assert.rejects(service.activate(target.providerId, target.version, target.artifactSha256, true, true), /managed stop interrupted/);
      assert.equal(journal.read()?.phase, 'prepared'); assert.throws(() => gate.reserveStart());
      assert.equal(shutdown, 0);
      await service.rollback(true);
      assert.equal(journal.read()?.phase, 'rollback-restarting');
      assert.deepEqual(journal.read()?.previouslyActive, [id]); assert.equal(shutdown, 1);
    } finally { process.chdir(cwd); fs.rmSync(root, { recursive: true, force: true }); }
  });
});
