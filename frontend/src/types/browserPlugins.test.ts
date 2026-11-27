import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BROWSER_PLUGIN_JOB_ID_PATTERN,
  TERMINAL_BROWSER_PLUGIN_JOB_STATES,
  acceptableSignedBundle, browserPluginJobMissing,
  acceptableApprovedCatalogId,
  canCancelBrowserPluginJob,
  canInspectBrowserPluginHost,
  newestBrowserPluginJob,
  sameBrowserRelease, packageFormatLabel, maySubmitBrowserUpload, mayActivateBrowserRelease,
  type BrowserPluginPackage, type BrowserPluginPreflight, type BrowserPluginActivationPreview, type BrowserPluginSwitchStatus,
  type BrowserPluginJob,
} from './browserPlugins.ts';

const job: BrowserPluginJob = {
  id: '7cb9ce86-35fe-4fc7-9180-6ca4993b2a21',
  package: { providerId: 'obscura', version: '1.2.3', artifactSha256: 'a'.repeat(64),
    runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' },
  state: 'verifying', revision: 8, progressPercent: 40,
  createdAt: '2026-11-23T00:00:00.000Z', updatedAt: '2026-11-23T00:00:01.000Z',
};

test('progress polling never regresses after an older in-flight response', () => {
  assert.equal(newestBrowserPluginJob(job, { ...job, revision: 7, progressPercent: 20 }), job);
  assert.equal(newestBrowserPluginJob(job, { ...job, revision: 9, progressPercent: 60 }).revision, 9);
  assert.equal(newestBrowserPluginJob(undefined, job), job);
  assert.equal(newestBrowserPluginJob({ ...job, id: 'other' }, job), job);
});

test('signed archive intake validates user input before the server checks signature', () => {
  const max = 48 * 1024 * 1024;
  assert.equal(acceptableSignedBundle({ name: 'obscura.zip', size: max }, max), true);
  assert.equal(acceptableSignedBundle({ name: 'obscura.ZIP', size: 12 }, max), true);
  assert.equal(acceptableSignedBundle({ name: 'obscura.js', size: 12 }, max), false);
  assert.equal(acceptableSignedBundle({ name: 'obscura.zip', size: 0 }, max), false);
  assert.equal(acceptableSignedBundle({ name: 'obscura.zip', size: max + 1 }, max), false);
  assert.equal(acceptableSignedBundle(null, max), false);
});

test('catalog accepts IDs only, never arbitrary URLs or paths', () => {
  assert.equal(acceptableApprovedCatalogId('approved-obscura'), true);
  for (const id of ['https://example.com/plugin.zip', 'file:///tmp/a', '../x', 'X123', 'ab', 'x a']) {
    assert.equal(acceptableApprovedCatalogId(id), false, id);
  }
});

test('cancellation is not offered after atomic publication or terminal state', () => {
  for (const state of ['queued', 'acquiring-lease', 'fetching', 'verifying', 'staging'] as const) {
    assert.equal(canCancelBrowserPluginJob(state), true);
  }
  for (const state of ['publishing', 'cancel-requested', ...TERMINAL_BROWSER_PLUGIN_JOB_STATES] as const) {
    assert.equal(canCancelBrowserPluginJob(state), false);
  }
});

test('only published versions have host preflight available', () => {
  for (const state of ['installed', 'available', 'compatible'] as const) assert.equal(canInspectBrowserPluginHost(state), true);
  for (const state of ['staged', 'discovered', 'failed', 'quarantined', 'disabled', 'removal-pending'] as const)
    assert.equal(canInspectBrowserPluginHost(state), false);
});

test('stored job IDs must be UUIDs; no path or URL injection', () => {
  assert.equal(BROWSER_PLUGIN_JOB_ID_PATTERN.test(job.id), true);
  assert.equal(BROWSER_PLUGIN_JOB_ID_PATTERN.test('../anything'), false);
  assert.equal(BROWSER_PLUGIN_JOB_ID_PATTERN.test(''), false);
  assert.equal(BROWSER_PLUGIN_JOB_ID_PATTERN.test('https://host/path'), false);
});

const pkg: BrowserPluginPackage = { ...job.package, state: 'compatible', revision: 1,
  createdAt: job.createdAt, updatedAt: job.updatedAt, featureWarnings: [], activationSupportedInI1: false };
const preview: BrowserPluginActivationPreview = { ...job.package, compatibilityStatus: 'ready', hostRunnable: true,
  hostFindings: [], warnings: [], blockers: [], mayActivate: true, noSessionsChanged: true };
const status: BrowserPluginSwitchStatus = { phase: 'idle', operationId: null, revision: null,
  previouslyReadyCount: null, featureWarningCodes: [], currentRuntime: { initialized: true, ready: true, reference: null },
  activeReference: null, activationEnabled: true, optionalFeaturePolicy: 'warn-only' };

test('package format is identified only from a verified matching preflight, not runtime kind', () => {
  const receipt: BrowserPluginPreflight = { ...job.package, manifestSchemaVersion: 2,
    runnableOnHost: true, checkedAt: job.updatedAt, state: 'compatible', host: { os: 'linux', arch: 'x64', abi: 'gnu' },
    findings: [], featurePolicy: '', productionActivationEnabled: false };
  assert.equal(packageFormatLabel(pkg), 'formatUnverified');
  assert.equal(packageFormatLabel(pkg, receipt), 'legacyPackage');
  assert.equal(packageFormatLabel(pkg, { ...receipt, manifestSchemaVersion: 3 }), 'standardPackage');
  assert.equal(packageFormatLabel(pkg, { ...receipt, artifactSha256: 'b'.repeat(64) }), 'formatUnverified');
  assert.equal(packageFormatLabel(pkg, { ...receipt, manifestSchemaVersion: undefined }), 'formatUnverified');
  assert.equal(sameBrowserRelease(pkg, { ...pkg, version: '1.2.4' }), false);
});

test('tracked nonterminal or unknown jobs cannot be replaced by another upload', () => {
  assert.equal(maySubmitBrowserUpload(null), true);
  assert.equal(maySubmitBrowserUpload(job.id), false);
  assert.equal(maySubmitBrowserUpload(job.id, job), false);
  assert.equal(maySubmitBrowserUpload(job.id, { ...job, id: 'other', state: 'complete' }), false);
  for (const state of TERMINAL_BROWSER_PLUGIN_JOB_STATES) assert.equal(maySubmitBrowserUpload(job.id, { ...job, state }), true);
});

test('activation UI fails closed for stale or mismatched server evidence and blocking findings', () => {
  const good = { enabled: true, pkg, preview, status, evidenceFresh: true, busy: false, confirmed: true, acknowledged: true };
  assert.equal(mayActivateBrowserRelease(good), true);
  for (const bad of [{ enabled: false }, { evidenceFresh: false }, { busy: true }, { confirmed: false }, { acknowledged: false },
    { status: undefined }, { preview: undefined }, { status: { ...status, activationEnabled: false } },
    { status: { ...status, phase: 'restarting' as const } }, { preview: { ...preview, mayActivate: false } },
    { preview: { ...preview, blockers: ['V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED'] } },
    { preview: { ...preview, artifactSha256: 'b'.repeat(64) } }]) assert.equal(mayActivateBrowserRelease({ ...good, ...bad }), false);
});

test('Phase 6 attempt keys use cryptographic randomness and valid backend syntax', async () => {
  const {newBrowserPluginAttemptKey} = await import('./browserPlugins.ts');
  const keys = Array.from({length:64},newBrowserPluginAttemptKey);
  assert.equal(new Set(keys).size,keys.length);
  assert.ok(keys.every(k=>/^[a-zA-Z0-9._:-]{8,128}$/.test(k)));
});

test('Phase 6 download progress is separate, retry-aware, and hidden after publication', async () => {
  const {activeBrowserPluginDownload} = await import('./browserPlugins.ts');
  const download = {artifactId:'engine',attempt:1,bytesReceived:80,totalBytes:100};
  const staging = {...job,state:'staging' as const,download};
  assert.equal(activeBrowserPluginDownload(staging),download);
  assert.equal(activeBrowserPluginDownload({...staging,state:'publishing'}),undefined);
  assert.equal(activeBrowserPluginDownload({...staging,state:'complete'}),undefined);
  assert.equal(activeBrowserPluginDownload({...staging,download:{...download,bytesReceived:101}}),undefined);
  assert.equal(activeBrowserPluginDownload({...staging,download:{...download,bytesReceived:-1}}),undefined);
  const retry = {...staging,revision:9,download:{...download,attempt:2,bytesReceived:0}};
  assert.equal(activeBrowserPluginDownload(newestBrowserPluginJob(staging,retry))?.bytesReceived,0);
  assert.equal(activeBrowserPluginDownload(newestBrowserPluginJob(retry,staging))?.attempt,2);
});

test('Phase 6 states and server terminal flag drive polling, not artifact publication', async () => {
  const { isTerminalBrowserPluginJob } = await import('./browserPlugins.ts');
  for (const state of ['artifact-published', 'preparing', 'checking-compatibility', 'registry-published'] as const) {
    const current = { ...job, state, artifactPublished: true, terminal: false };
    assert.equal(isTerminalBrowserPluginJob(current), false);
    assert.equal(maySubmitBrowserUpload(job.id, current), false);
    assert.equal(canCancelBrowserPluginJob(state), true);
  }
  for (const state of ['blocked', 'ready', 'complete', 'failed', 'cancelled', 'recovery-required'] as const) {
    assert.equal(isTerminalBrowserPluginJob({ ...job, state, terminal: true }), true);
    assert.equal(isTerminalBrowserPluginJob({ ...job, state }), true);
    assert.equal(canCancelBrowserPluginJob(state), false);
  }
  assert.equal(isTerminalBrowserPluginJob({ ...job, state: 'preparing', terminal: true }), true);
});


test('only a structured missing-job response releases stale installation tracking', () => {
  const apiError = (status: number, code?: string) => Object.assign(new Error('job lookup failed'), { status, code });
  assert.equal(browserPluginJobMissing(apiError(404, 'JOB_NOT_FOUND')), true);
  for (const error of [apiError(404), apiError(404, 'PACKAGE_NOT_FOUND'), apiError(503, 'JOB_NOT_FOUND'), apiError(403), new TypeError('network failure'), undefined])
    assert.equal(browserPluginJobMissing(error), false);
});
