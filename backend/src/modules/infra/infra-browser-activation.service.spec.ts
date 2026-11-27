import { strict as assert } from 'node:assert';
import { InfraBrowserActivationService } from './infra-browser-activation.service';

const directRef = { origin: 'built-in', providerId: 'chromium', version: 'built-in' } as const;
const managedRef = { origin: 'installed-package', providerId: 'obscura', version: '1.0.0', artifactSha256: 'a'.repeat(64) } as const;
function fixture() {
  const calls: string[] = [];
  let directPhase = 'idle'; let managedPhase = 'idle'; let configured = 'chromium';
  const service = new InfraBrowserActivationService({ snapshot: () => ({ resolveReference: (ref: typeof directRef | typeof managedRef) => {
    if (ref.providerId === 'chromium') return { descriptor: { reference: directRef, runtimeKind: 'chromium-direct' } };
    if (ref.providerId === 'obscura') return { descriptor: { reference: managedRef, runtimeKind: 'managed-cdp' } };
    throw new Error('not registered');
  } }) } as never, { getSelection: () => ({ configured: { type: configured } }) } as never,
    { getStatus: () => ({ phase: directPhase }), activate: async () => calls.push('direct.activate'),
      verify: async () => calls.push('direct.verify'), verifyRollback: async () => calls.push('direct.verifyRollback'),
      rollback: async () => calls.push('direct.rollback'), clearTerminal: async () => calls.push('direct.clear') } as never,
    { status: async () => ({ phase: managedPhase }), activate: async () => calls.push('managed.activate'),
      verify: async () => calls.push('managed.verify'), verifyRollback: async () => calls.push('managed.verifyRollback'),
      rollback: async () => calls.push('managed.rollback'), clearTerminal: async () => calls.push('managed.clear') } as never);
  return { service, calls, setPhases: (d: string, m: string) => { directPhase = d; managedPhase = m; },
    setConfigured: (value: string) => { configured = value; } };
}
describe('Unified browser activation dispatch', () => {
  it('dispatches exact references and requires a staged direct target', async () => {
    const f = fixture();
    await f.service.activate(directRef, true, 'copy', false);
    await f.service.activate(managedRef, true, 'fresh', true);
    f.setConfigured('brave');
    await assert.rejects(f.service.activate(directRef, true, 'fresh', false));
    assert.deepEqual(f.calls, ['direct.activate', 'managed.activate']);
  });
  it('rejects unconfirmed activation, wrong hash and managed copy', async () => {
    const f = fixture();
    await assert.rejects(f.service.activate(directRef, false, 'fresh', false));
    await assert.rejects(f.service.activate({ ...managedRef, artifactSha256: 'b'.repeat(64) }, true, 'fresh', true));
    await assert.rejects(f.service.activate(managedRef, true, 'copy', true));
    assert.deepEqual(f.calls, []);
  });
  it('dispatches verification and rollback using journal ownership and refuses dual journals', async () => {
    const f = fixture();
    f.setPhases('rollback-restarting', 'idle'); await f.service.verify();
    f.setPhases('idle', 'verified'); await f.service.rollback(true); await f.service.clearTerminal(true);
    f.setPhases('idle', 'rollback-restarting'); await f.service.verify();
    f.setPhases('verified', 'verified'); await assert.rejects(f.service.rollback(true));
    assert.deepEqual(f.calls, ['direct.verifyRollback', 'managed.rollback', 'managed.clear', 'managed.verifyRollback']);
  });
});

describe('Unified Save automatic verification', () => {
  function harness() {
    let phase = 'restarting';
    let auto = true;
    let liveReference: typeof managedRef | null = managedRef;
    let activeReference: typeof managedRef | null = null;
    let fail = true;
    const verified: Array<string | undefined> = [];
    const service = new InfraBrowserActivationService({ snapshot: () => ({ resolveReference: () => ({
      descriptor: { reference: managedRef, runtimeKind: 'managed-cdp' } }) }) } as never, {} as never,
      { getStatus: () => ({ phase: 'idle' }) } as never,
      { status: async () => ({ phase, operationId: 'saved-op', automaticVerification: auto ? true : undefined,
        targetProvider: { reference: managedRef }, currentRuntime: { initialized: true, ready: true, reference: liveReference }, activeReference }),
        verify: async (id: string | undefined) => {
          verified.push(id);
          if (fail) throw { getResponse: () => ({ code: 'WHATSAPP_SESSIONS_NOT_RECOVERED' }) };
          phase = 'verified'; activeReference = managedRef;
        },
        activate: async () => { throw new Error('unexpected activation drain'); },
      } as never);
    return { service, verified,
      tick: () => (service as unknown as { resumeAutomaticVerification(): Promise<void> }).resumeAutomaticVerification(),
      setFail: (value: boolean) => { fail = value; }, setAuto: (value: boolean) => { auto = value; },
      setLiveReference: (value: typeof managedRef | null) => { liveReference = value; } };
  }
  it('retries the same durable operation after incomplete recovery and stops after verified', async () => {
    const f = harness();
    await f.tick();
    assert.equal((await f.service.status()).automaticVerificationPendingReason, 'WHATSAPP_SESSIONS_NOT_RECOVERED');
    f.setFail(false); await f.tick(); await f.tick();
    assert.deepEqual(f.verified, ['saved-op', 'saved-op']);
    assert.equal((await f.service.status()).managed.phase, 'verified');
    assert.equal((await f.service.status()).automaticVerificationPendingReason, undefined);
    assert.deepEqual(await f.service.activate(managedRef, true, 'fresh', true), { accepted: true, restarting: false, unchanged: true });
  });
  it('does not verify an old journal or a runtime generation that has not restarted', async () => {
    const f = harness();
    f.setAuto(false); await f.tick();
    f.setAuto(true); f.setLiveReference(null); await f.tick();
    assert.deepEqual(f.verified, []);
  });
});
