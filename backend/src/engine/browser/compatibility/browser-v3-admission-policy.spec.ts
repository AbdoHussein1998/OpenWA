import * as assert from 'node:assert/strict';
import { v3AdmissionBlockers, v3UncertifiedHostGates, v3CurrentProductionBlockers } from './browser-v3-admission-policy';

describe('V3 identical read-only production admission decisions', () => {
  const base = {
    platform: 'linux' as const,
    durableProfileRoot: '/srv/openwa-browser-profiles',
    proxyMode: 'none' as const,
    featureWarnings: [] as readonly { code: string }[],
  };
  it('never uses manifest claims or a switch flag to waive native containment', () => {
    assert.deepEqual(v3UncertifiedHostGates(base), ['V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED']);
  });
  it('reports multiple independent blockers for operator diagnostics', () => {
    const result = v3UncertifiedHostGates({ ...base, platform: 'win32', proxyMode: 'host-private-channel-v1',
      durableProfileRoot: undefined, featureWarnings: [{ code: 'INDEXEDDB_NOT_TESTED' }] });
    assert.deepEqual(result, [
      'V3_WINDOWS_JOB_AND_LISTENER_NOT_CERTIFIED',
      'V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED',
      'V3_WHATSAPP_FEATURE_EVIDENCE_REQUIRED',
      'V3_PROXY_EGRESS_NOT_CERTIFIED',
      'V3_DURABLE_PROFILE_ROOT_REQUIRED',
    ]);
  });
  it('includes current runtime and probe blockers without weakening the host policy', () => {
    const result = v3CurrentProductionBlockers(base);
    assert.equal(result[0], 'V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED');
    assert.ok(result.includes('V3_NATIVE_SUPERVISOR_NOT_INTEGRATED'));
    assert.ok(result.includes('V3_PROTECTED_CDP_RELAY_NOT_IMPLEMENTED'));
    assert.ok(result.includes('V3_COMPATIBILITY_PROBE_NOT_RUN'));
    const windows = v3CurrentProductionBlockers({ ...base, platform: 'win32' });
    assert.equal(windows.filter(code => code === 'V3_WINDOWS_JOB_AND_LISTENER_NOT_CERTIFIED').length, 1);
    assert.ok(Object.isFrozen(result));
  });
  it('requires all independent host and product evidence when a real attestor is added', () => {
    assert.deepEqual(v3AdmissionBlockers({ ...base, nativeIsolationCertified: true,
      windowsJobAndListenerCertified: true, proxyEgressCertified: true }), []);
    assert.deepEqual(v3AdmissionBlockers({ ...base, nativeIsolationCertified: true,
      windowsJobAndListenerCertified: true, proxyEgressCertified: false,
      proxyMode: 'host-private-channel-v1' }), ['V3_PROXY_EGRESS_NOT_CERTIFIED']);
  });
});
