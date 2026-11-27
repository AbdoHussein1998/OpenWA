import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browserSaveBlocker, browserSaveStamp, browserRecheckAllowed, registryUsable, installedActivationAllowed, protectedRelease, referenceKey, recoveryStamp, recoveryActionAllowed, lifecycleActionAllowed,
  type BrowserRegistryEntry, type UnifiedBrowserActivationStatus } from './browserRegistry.ts';
import type { BrowserPluginActivationPreview, BrowserPluginCapabilities } from './browserPlugins.ts';
const ref = { origin: 'installed-package' as const, providerId: 'example', version: '1.0.0', artifactSha256: 'a'.repeat(64) };
const entry: BrowserRegistryEntry = { descriptor: { reference: ref, displayName: 'Example', runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' }, readiness: 'recorded-evidence', verifiedNetworkSupport: 'unknown', packageState: 'compatible' };
const preview: BrowserPluginActivationPreview = { ...ref, runtimeKind: 'managed-cdp', profileKind: 'isolated-volume', compatibilityStatus: 'ready', hostRunnable: true, hostFindings: [], warnings: [], blockers: [], mayActivate: true, noSessionsChanged: true };
const status: UnifiedBrowserActivationStatus = { strategy: null, direct: { phase: 'idle' }, managed: { phase: 'idle', operationId: null, revision: null, previouslyReadyCount: null, featureWarningCodes: [], activeReference: null, currentRuntime: { initialized: true, ready: true, reference: null }, activationEnabled: true, optionalFeaturePolicy: 'warn-only' } };
test('registry must be complete and current', () => {
  const snapshot = { generation: 1, entries: [entry], stale: false };
  assert.equal(registryUsable(snapshot), true);
  assert.equal(registryUsable({ ...snapshot, stale: true }), false);
  assert.equal(registryUsable({ ...snapshot, packageCatalogError: 'CORRUPT' }), false);
  assert.equal(registryUsable(undefined), false);
});
test('only matching exact-version preview with no blockers can enable activation', () => {
  assert.equal(installedActivationAllowed(entry, preview), true);
  assert.equal(installedActivationAllowed(entry, undefined), false);
  assert.equal(installedActivationAllowed(entry, { ...preview, artifactSha256: 'b'.repeat(64) }), false);
  assert.equal(installedActivationAllowed(entry, { ...preview, mayActivate: false }), false);
  assert.equal(installedActivationAllowed(entry, { ...preview, blockers: ['V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED'] }), false);
  assert.equal(installedActivationAllowed({ ...entry, readiness: 'blocked' }, preview), false);
  assert.notEqual(referenceKey(ref), referenceKey({ ...ref, artifactSha256: 'b'.repeat(64) }));
});
test('active, loaded, previous and target release pins are protected', () => {
  assert.equal(protectedRelease(ref, status), false);
  assert.equal(protectedRelease(ref, { ...status, managed: { ...status.managed, activeReference: ref } }), true);
  assert.equal(protectedRelease(ref, { ...status, managed: { ...status.managed, currentRuntime: { ...status.managed.currentRuntime, reference: ref } } }), true);
  const pin = { reference: { ...ref, runtimeKind: 'managed-cdp' as const, profileKind: 'isolated-volume' as const } };
  for (const key of ['previousProvider', 'targetProvider']) assert.equal(protectedRelease(ref, { ...status, managed: { ...status.managed, [key]: pin } }), true);
  assert.equal(protectedRelease(ref, { ...status, managed: { ...status.managed, activeReference: { ...ref, version: '2.0.0' } } }), false);
});
test('recovery confirmation expires on revision, operation or phase changes', () => {
  const direct: UnifiedBrowserActivationStatus = { ...status, strategy: 'chromium-direct', direct: { phase: 'awaiting-verification', operationId: 'a' } };
  assert.notEqual(recoveryStamp(direct), recoveryStamp({ ...direct, direct: { phase: 'awaiting-verification', operationId: 'b' } }));
  assert.notEqual(recoveryStamp(direct), recoveryStamp({ ...direct, direct: { phase: 'verified', operationId: 'a' } }));
  const managed: UnifiedBrowserActivationStatus = { ...status, strategy: 'managed-cdp', managed: { ...status.managed, phase: 'restarting', operationId: 'a', revision: 1 } };
  assert.notEqual(recoveryStamp(managed), recoveryStamp({ ...managed, managed: { ...managed.managed, revision: 2 } }));
});

test('generic restart cannot bypass unresolved activation or a managed selection', async () => {
  const { genericBrowserRestartBlocked } = await import('./browserRegistry.ts');
  assert.equal(genericBrowserRestartBlocked(undefined), true);
  assert.equal(genericBrowserRestartBlocked(status), false);
  assert.equal(genericBrowserRestartBlocked({ ...status, strategy: 'chromium-direct', direct: { phase: 'restarting' } }), true);
  assert.equal(genericBrowserRestartBlocked({ ...status, strategy: 'chromium-direct', direct: { phase: 'verified' } }), false);
  assert.equal(genericBrowserRestartBlocked({ ...status, strategy: 'managed-cdp' }), true);
  assert.equal(genericBrowserRestartBlocked({ ...status, managed: { ...status.managed, activeReference: ref } }), true);
});

test('interrupted activation and rollback can only request recovery rollback', () => {
  for (const phase of ['prepared', 'rollback-prepared'] as const) {
    for (const strategy of ['chromium-direct', 'managed-cdp'] as const) {
      const interrupted: UnifiedBrowserActivationStatus = strategy === 'chromium-direct'
        ? { ...status, strategy, direct: { phase, operationId: 'op' } }
        : { ...status, strategy, managed: { ...status.managed, phase, operationId: 'op', revision: 1 } };
      assert.equal(recoveryActionAllowed(interrupted, 'rollback'), true);
      assert.equal(recoveryActionAllowed(interrupted, 'verify'), false);
      assert.equal(recoveryActionAllowed(interrupted, 'clear'), false);
      assert.notEqual(recoveryStamp(interrupted), recoveryStamp(status));
    }
  }
});

test('recovery buttons require a journal and match direct and managed phases', () => {
  assert.equal(recoveryActionAllowed(undefined, 'rollback'), false);
  assert.equal(recoveryActionAllowed(status, 'rollback'), false);
  const direct: UnifiedBrowserActivationStatus = { ...status, strategy: 'chromium-direct', direct: { phase: 'restarting', operationId: 'op' } };
  assert.equal(recoveryActionAllowed(direct, 'verify'), false);
  assert.equal(recoveryActionAllowed({ ...direct, direct: { ...direct.direct, phase: 'awaiting-verification' } }, 'verify'), true);
  assert.equal(recoveryActionAllowed({ ...direct, direct: { ...direct.direct, phase: 'rollback-restarting' } }, 'verify'), true);
  assert.equal(recoveryActionAllowed({ ...direct, direct: { phase: 'prepared' } }, 'rollback'), false);
  const managed: UnifiedBrowserActivationStatus = { ...status, strategy: 'managed-cdp', managed: { ...status.managed, phase: 'restarting', operationId: 'op', revision: 1 } };
  assert.equal(recoveryActionAllowed(managed, 'verify'), true);
  assert.equal(recoveryActionAllowed({ ...managed, managed: { ...managed.managed, phase: 'aborted' } }, 'clear'), true);
});

const capabilities: BrowserPluginCapabilities = {
  schemaVersion: 1, installationEnabled: true, catalogInstallEnabled: false, hostPreflightEnabled: true,
  permissionPreparationEnabled: false, compatibilityVerificationEnabled: false, trustedCompatibilityReportsEnabled: false,
  versionedActivationEnabled: false, disableOrRemoveEnabled: true, enablePackageEnabled: true, failedStagingCleanupEnabled: true,
  jobEventStreamingEnabled: false, maxSignedZipBytes: 1024, optionalFeaturePolicy: 'warn-only',
};

test('re-enable is capability gated, only disabled exact releases qualify and cannot activate', () => {
  const disabled: BrowserRegistryEntry = { ...entry, packageState: 'disabled' };
  assert.equal(lifecycleActionAllowed('enable', disabled, status, capabilities), true);
  assert.equal(lifecycleActionAllowed('enable', disabled, status, { ...capabilities, enablePackageEnabled: undefined }), false);
  assert.equal(lifecycleActionAllowed('enable', entry, status, capabilities), false);
  assert.equal(lifecycleActionAllowed('enable', { ...disabled, packageState: 'removal-pending' }, status, capabilities), false);
  assert.equal(lifecycleActionAllowed('enable', { ...disabled, descriptor: { ...disabled.descriptor, reference: { ...ref, artifactSha256: 'bad' } } }, status, capabilities), false);
  assert.equal(installedActivationAllowed(disabled, preview), false);
  assert.equal(installedActivationAllowed({ ...disabled, packageState: 'installed' }, preview), false);
});

test('lifecycle requests refuse protected versions, unresolved journals and missing state', () => {
  const disabled: BrowserRegistryEntry = { ...entry, packageState: 'disabled' };
  for (const action of ['enable', 'remove', 'cleanup'] as const) {
    assert.equal(lifecycleActionAllowed(action, disabled, undefined, capabilities), false);
    assert.equal(lifecycleActionAllowed(action, disabled, { ...status, managed: { ...status.managed, activeReference: ref } }, capabilities), false);
    assert.equal(lifecycleActionAllowed(action, disabled, { ...status, strategy: 'chromium-direct', direct: { phase: 'prepared', operationId: 'op' } }, capabilities), false);
  }
  assert.equal(lifecycleActionAllowed('cleanup', disabled, status, { ...capabilities, disableOrRemoveEnabled: false }), true);
  assert.equal(lifecycleActionAllowed('remove', disabled, status, { ...capabilities, disableOrRemoveEnabled: false }), false);
  assert.equal(lifecycleActionAllowed('disable', entry, status, capabilities), true);
});


test('V3 static recheck is exact installed release only and does not imply activation', () => {
  const caps: BrowserPluginCapabilities = {...capabilities, v3Runtime: {platform: 'linux', architecture: 'x64', cgroupMount: 'read-only', productionLauncherAvailable: false, protectedCdpRelayAvailable: false, proxyEgressCertified: false, compatibilityProbeAvailable: false, blockers: ['V3_NATIVE_SUPERVISOR_NOT_INTEGRATED']}};
  assert.equal(browserRecheckAllowed(entry, caps), true);
  assert.equal(browserRecheckAllowed(entry, capabilities), false);
  assert.equal(browserRecheckAllowed({...entry, packageState: 'disabled'}, caps), false);
  assert.equal(browserRecheckAllowed({...entry, descriptor: {...entry.descriptor, reference: {...ref, artifactSha256: 'invalid'}}}, caps), false);
  assert.equal(installedActivationAllowed({...entry, readiness: 'blocked'}, preview), false);
});


const hostInventory = {
  drivers: [{ type: 'brave', displayName: 'Brave', source: 'built-in' as const, available: true, check: 'filesystem-only' as const },
    { type: 'chromium', displayName: 'Chromium', source: 'built-in' as const, available: true, check: 'filesystem-only' as const }],
  selection: { running: { type: 'brave', executablePath: '', profileBasePath: '/profiles/brave' },
    configured: { type: 'brave', executablePath: '', profileBasePath: '/profiles/brave' }, pendingRestart: false,
    envPinned: [] as string[], activation: 'restart-required' as const, blockedByPluginOverride: false },
};
const builtin: BrowserRegistryEntry = { descriptor: { reference: { origin: 'built-in', providerId: 'chromium', version: 'built-in' },
  displayName: 'Chromium', runtimeKind: 'chromium-direct', profileKind: 'chromium-user-data-dir' }, readiness: 'host-check-required', verifiedNetworkSupport: 'unknown' };
const eligibleCaps = { ...capabilities, versionedActivationEnabled: true };
const staged = { ...hostInventory, selection: { ...hostInventory.selection, pendingRestart: true,
  configured: { type: 'chromium', executablePath: '', profileBasePath: '/profiles/chromium' } } };

test('Save only accepts an installed release with exact current preview and enabled backend activation', () => {
  assert.equal(browserSaveBlocker(entry, status, hostInventory, eligibleCaps, preview), undefined);
  for (const candidate of [undefined, { ...preview, artifactSha256: 'b'.repeat(64) }, { ...preview, blockers: ['NATIVE_NOT_CERTIFIED'] }, { ...preview, compatibilityStatus: 'blocked' as const }]) {
    assert.equal(browserSaveBlocker(entry, status, hostInventory, eligibleCaps, candidate), 'notEligible');
  }
  assert.equal(browserSaveBlocker({ ...entry, securityReadiness: false }, status, hostInventory, eligibleCaps, preview), 'notEligible');
  assert.equal(browserSaveBlocker({ ...entry, reportStatus: 'blocked' }, status, hostInventory, eligibleCaps, preview), 'notEligible');
  assert.equal(browserSaveBlocker(entry, status, hostInventory, capabilities, preview), 'notEligible');
  assert.equal(browserSaveBlocker(entry, status, staged, eligibleCaps, preview), 'configurationLocked');
});
test('Save respects staging, current host selection, pinning and unsupported reverse transitions', () => {
  assert.equal(browserSaveBlocker(builtin, status, hostInventory, undefined, undefined), 'stagingRequired');
  assert.equal(browserSaveBlocker(builtin, status, staged, undefined, undefined), undefined);
  assert.equal(browserSaveBlocker(builtin, status, { ...staged, selection: { ...staged.selection, envPinned: ['BROWSER_TYPE'] } }, undefined, undefined), 'configurationLocked');
  assert.equal(browserSaveBlocker(builtin, { ...status, managed: { ...status.managed, activeReference: ref } }, staged, undefined, undefined), 'reverseUnsupported');
  const brave = { ...builtin, descriptor: { ...builtin.descriptor, reference: { origin: 'built-in' as const, providerId: 'brave', version: 'built-in' } } };
  assert.equal(browserSaveBlocker(brave, status, hostInventory, undefined, undefined), 'unchanged');
});
test('Save fails closed with missing status, retained journal, and exact active installed selection', () => {
  assert.equal(browserSaveBlocker(entry, undefined, hostInventory, eligibleCaps, preview), 'statusUnavailable');
  assert.equal(browserSaveBlocker(entry, { ...status, strategy: 'managed-cdp', managed: { ...status.managed, phase: 'verified' } }, hostInventory, eligibleCaps, preview), 'journalPending');
  assert.equal(browserSaveBlocker(entry, { ...status, managed: { ...status.managed, activeReference: ref, currentRuntime: { ...status.managed.currentRuntime, reference: ref } } }, hostInventory, eligibleCaps, preview), 'unchanged');
});
test('confirmation is bound to generation, exact reference, staged configuration and migration mode', () => {
  const snap = { generation: 1, entries: [builtin], stale: false };
  const stamp = browserSaveStamp(builtin, snap, status, staged, 'fresh');
  assert.notEqual(stamp, browserSaveStamp(builtin, { ...snap, generation: 2 }, status, staged, 'fresh'));
  assert.notEqual(stamp, browserSaveStamp(builtin, snap, status, staged, 'copy'));
  assert.notEqual(stamp, browserSaveStamp(builtin, snap, status, hostInventory, 'fresh'));
  const pluginSnap = { generation: 1, entries: [entry], stale: false };
  const pluginStamp = browserSaveStamp(entry, pluginSnap, status, hostInventory, 'fresh', preview);
  assert.notEqual(pluginStamp, browserSaveStamp(entry, pluginSnap, status, hostInventory, 'fresh', { ...preview, warnings: [{ code: 'OPTIONAL', checkId: 'feature', status: 'unsupported', consequence: 'Feature unavailable' }] }));
});
