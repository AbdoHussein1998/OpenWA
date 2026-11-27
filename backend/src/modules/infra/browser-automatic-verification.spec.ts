import { strict as assert } from 'node:assert';
import { automaticVerificationFailure, automaticVerificationTask, type AutomaticVerificationStatus } from './browser-automatic-verification';

const directRef = { origin: 'built-in', providerId: 'brave', version: 'built-in' } as const;
const installedRef = { origin: 'installed-package', providerId: 'chromium-raw-v3', version: '1.0.0-lab.2', artifactSha256: 'a'.repeat(64) } as const;
const direct = { phase: 'idle' };
const managed = { phase: 'restarting', operationId: 'op', automaticVerification: true as const,
  previousProvider: { reference: directRef }, targetProvider: { reference: installedRef },
  currentRuntime: { initialized: true, ready: true, reference: installedRef } };
const state: AutomaticVerificationStatus = { strategy: 'managed-cdp', direct, managed };

describe('Automatic post-restart browser verification selection', () => {
  it('only resumes opt-in journals for a matching loaded installed runtime', () => {
    assert.deepEqual(automaticVerificationTask(state), { strategy: 'managed-cdp', operationId: 'op', rollback: false });
    assert.equal(automaticVerificationTask({ ...state, managed: { ...managed, automaticVerification: undefined } }), null);
    assert.equal(automaticVerificationTask({ ...state, managed: { ...managed, currentRuntime: { ...managed.currentRuntime, ready: false } } }), null);
    assert.equal(automaticVerificationTask({ ...state, managed: { ...managed, currentRuntime: { ...managed.currentRuntime, initialized: false } } }), null);
    assert.equal(automaticVerificationTask({ ...state, managed: { ...managed, currentRuntime: { ...managed.currentRuntime, reference: { ...installedRef, artifactSha256: 'b'.repeat(64) } } } }), null);
  });
  it('does not act on incomplete or terminal journal phases', () => {
    for (const phase of ['idle', 'prepared', 'rollback-prepared', 'verified', 'rolled-back', 'aborted'])
      assert.equal(automaticVerificationTask({ ...state, managed: { ...managed, phase } }), null);
  });
  it('recognizes rollback only when the previous runtime is loaded', () => {
    const rollback = { ...managed, phase: 'rollback-restarting' };
    assert.equal(automaticVerificationTask({ ...state, managed: rollback }), null);
    assert.deepEqual(automaticVerificationTask({ ...state, managed: { ...rollback, currentRuntime: { ...managed.currentRuntime, reference: null } } }), { strategy: 'managed-cdp', operationId: 'op', rollback: true });
  });
  it('waits for the direct strategy post-boot projection', () => {
    const status: AutomaticVerificationStatus = { ...state, strategy: 'chromium-direct', direct: { phase: 'restarting', automaticVerification: true, operationId: 'direct-op' } };
    assert.equal(automaticVerificationTask(status), null);
    assert.deepEqual(automaticVerificationTask({ ...status, direct: { ...status.direct, phase: 'awaiting-verification' } }), { strategy: 'chromium-direct', operationId: 'direct-op', rollback: false });
  });
  it('only projects allowlisted reason codes, not raw errors or credentials', () => {
    assert.equal(automaticVerificationFailure({ getResponse: () => ({ code: 'WHATSAPP_SESSIONS_NOT_RECOVERED', password: 'secret' }) }), 'WHATSAPP_SESSIONS_NOT_RECOVERED');
    assert.equal(automaticVerificationFailure(new Error('sensitive')), 'BROWSER_AUTOMATIC_VERIFICATION_PENDING');
    assert.equal(automaticVerificationFailure({ getResponse: () => ({ code: 'secret' }) }), 'BROWSER_AUTOMATIC_VERIFICATION_PENDING');
  });
});
