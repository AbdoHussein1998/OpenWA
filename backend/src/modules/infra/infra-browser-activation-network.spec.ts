import { strict as assert } from 'node:assert';
import { BrowserSwitchGate } from '../../engine/browser/browser-switch-gate';
import { InfraBrowserV2ActivationService } from './infra-browser-v2-activation.service';

const target = { origin: 'installed-package', providerId: 'obscura', version: '1.0.0', artifactSha256: 'a'.repeat(64) } as const;
const record = { reference: target, revision: 1, state: 'compatible', runtimeKind: 'managed-cdp',
  profileKind: 'isolated-volume', compatibility: { reportSha256: 'b'.repeat(64) } };
const previous = { reference: { origin: 'built-in', providerId: 'brave', version: 'built-in' },
  runtimeKind: 'chromium-direct', profileKind: 'chromium-user-data-dir' };
function fixture(proxyUrl: string | null, v3: boolean) {
  const gate = new BrowserSwitchGate();
  let stops = 0; let shutdowns = 0;
  const service = new InfraBrowserV2ActivationService({ get: () => 'whatsapp-web.js' } as never,
    { getSelection: () => ({ running: { type: 'brave' }, pendingRestart: false, blockedByPluginOverride: false }) } as never,
    { getStatus: () => ({ phase: 'idle' }) } as never,
    { snapshot: () => ({ resolveReference: () => ({ revision: 1, packageState: 'compatible' }),
      resolveProvider: () => ({ descriptor: previous }) }) } as never,
    { getActiveSessionIds: () => [], stop: async () => { stops++; } } as never,
    { nodeId: 'local' } as never, gate, { shutdown: () => { shutdowns++; } } as never,
    { find: async () => [{ id: 'stopped-session', proxyUrl, nodeId: null }] } as never,
    { get: async () => record, getActiveReference: async () => null } as never,
    { getLaunchContract: async () => v3 ? { kind: 'standard-adapter-v1', proxyMode: 'none' } : { kind: 'legacy-chromium-v2' },
      inspect: async () => ({ runnableOnHost: true, entrypointPath: '/browser' }) } as never,
    {} as never, { view: async () => ({ securityReadiness: true, trustedReportAvailable: true, status: 'ready', warnings: [] }) } as never);
  // Isolate host flag and persisted journal dependencies without replacing the actual network or V3 gate.
  Object.defineProperty(service, 'assertEnabled', { value: () => {} });
  Object.defineProperty(service, 'journal', { value: { read: () => null } });
  return { service, gate, counters: () => [stops, shutdowns] };
}
describe('Phase 8 managed activation admission', () => {
  it('rejects a proxy configured on a stopped session before any stop or shutdown', async () => {
    const f = fixture('http://user:secret@proxy:8080', false);
    await assert.rejects(f.service.activate('obscura', '1.0.0', target.artifactSha256, true, true), error => {
      assert.ok(!String(error).includes('secret')); return true;
    });
    assert.deepEqual(f.counters(), [0, 0]); assert.equal(f.gate.draining, false); assert.equal(f.gate.switching, false);
  });
  it('still refuses V3 even with a claimed ready compatibility report', async () => {
    const f = fixture(null, true);
    await assert.rejects(f.service.activate('obscura', '1.0.0', target.artifactSha256, true, true));
    assert.deepEqual(f.counters(), [0, 0]); assert.equal(f.gate.draining, false); assert.equal(f.gate.switching, false);
  });
});
