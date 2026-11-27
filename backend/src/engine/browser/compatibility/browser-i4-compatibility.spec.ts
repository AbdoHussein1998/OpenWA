import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { strict as assert } from 'node:assert';
import type { BrowserCompatibilityCheck } from '../contracts/browser-compatibility-result';
import type { BrowserProviderDescriptor } from '../contracts/browser-provider-descriptor';
import type { BrowserInstalledArtifactService } from '../dependencies/browser-installed-artifact.service';
import type { BrowserManagedCdpProbeHarness } from '../runtime/browser-managed-cdp-probe-harness';
import { FilesystemBrowserPackageStore } from '../package-store/browser-package-store';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';
import { BrowserCompatibilityPolicy, BrowserCompatibilityGateError,
  hashBrowserCompatibilityReport } from './browser-compatibility-policy';
import { BrowserTrustedCompatibilityReportStore } from './browser-trusted-report-store';
import { LocalBrowserVerificationLeases } from './browser-verification-lease';
import { BrowserCompatibilityStatusReader } from './browser-compatibility-status';
import { BrowserCompatibilityRunner, browserVerifierFingerprint,
  type BrowserVerifierEnvironment } from './browser-compatibility-runner';

const environment: BrowserVerifierEnvironment = {
  applicationBuild: 'test-build-1', whatsappWebJsVersion: '1.34.8',
  puppeteerVersion: '24.1.0', probePlanRevision: 'i4-test-1',
};
const sha = 'b'.repeat(64);
async function setup(profileKind: 'isolated-volume' | 'ephemeral' = 'isolated-volume') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-i4-regression-'));
  const packages = new FilesystemBrowserPackageStore({root});
  const reference: InstalledBrowserReference = {providerId: 'obs-test', version: '0.2.7',
    origin: 'installed-package', artifactSha256: sha};
  await packages.reserveInstall({providerId: reference.providerId, version: reference.version,
    artifactSha256: sha, runtimeKind: 'managed-cdp', profileKind});
  await packages.advanceInstall(reference, 'validated');
  await packages.advanceInstall(reference, 'staged');
  const artifactPath = packages.paths.artifact(reference.providerId, reference.version);
  packages.paths.ensurePrivateDirectory(artifactPath);
  await packages.commitInstalled(reference, {verifiedArtifactSha256: sha, installDirectory: artifactPath});
  const descriptor = {reference, runtimeKind: 'managed-cdp', profileKind} as BrowserProviderDescriptor;
  let schemaVersion: 2 | 3 | undefined = 2;
  let digestChanged = false;
  let ownershipFails = false;
  let inspectionCount = 0;
  let launchFails = false;
  let stopFails = false;
  let binaryChanged = false;
  let launchCount = 0;
  let stopCount = 0;
  const artifacts = {inspect: async () => ({reference, manifestSchemaVersion: schemaVersion, runnableOnHost: !binaryChanged,
    entrypointPath: '/private/native', entrypointSha256: !binaryChanged ? (digestChanged && ++inspectionCount > 1 ? 'd' : 'a').repeat(64) : null,
    manifestSha256: 'c'.repeat(64), runtimeKind: 'managed-cdp'})} as unknown as BrowserInstalledArtifactService;
  const harness = {launchForIsolatedTest: async () => {
    launchCount++;
    if (launchFails) throw new Error('SECRET_FAKE_CDP_FAILURE');
    return {identity: {browser: {birthId: '123'}}, connection: {browserWSEndpoint: 'ws://127.0.0.1:9222/devtools/browser/test'},
      report: {browserVersion: 'Chrome/144', targetCreated: true, pageEvaluation: true, navigation: true, targetClosed: true},
      assertCdpOwned: async () => { if (ownershipFails) throw new Error('OWNERSHIP_LOST'); },
      stopAndVerify: async () => {stopCount++; if (stopFails) throw new Error('STOP_UNVERIFIED');}};
  }} as unknown as BrowserManagedCdpProbeHarness;
  let customChecks: BrowserCompatibilityCheck[] = [];
  const capabilities = {check: async () => customChecks};
  const reports = new BrowserTrustedCompatibilityReportStore({root,
    hmacKey: Buffer.from('f'.repeat(64)), runtimeFingerprint: browserVerifierFingerprint(environment)});
  const runner = new BrowserCompatibilityRunner(packages, artifacts, harness, reports, new LocalBrowserVerificationLeases(root), environment, capabilities,
    () => Date.parse('2026-11-23T11:00:00.000Z'));
  const lease = {sessionId: 'test-lease', ownerToken: 'owner', profileIdentity: 'profile', assertCurrent: async () => undefined};
  const clean = () => fs.rmSync(root, {recursive:true, force:true});
  return {root, packages, reference, descriptor, runner, reports, lease, clean,
    setSchemaVersion: (value: 2 | 3 | undefined) => {schemaVersion = value;},
    setLaunchFails: (value: boolean) => {launchFails = value;},
    setStopFails: (value: boolean) => {stopFails = value;},
    setDigestChanged: () => {digestChanged = true; inspectionCount = 0;},
    setOwnershipFails: () => {ownershipFails = true;},
    setBinaryChanged: (value: boolean) => {binaryChanged = value;},
    setChecks: (values: BrowserCompatibilityCheck[]) => {customChecks = values;},
    counts: () => ({launchCount, stopCount})};
}

const check = (id: BrowserCompatibilityCheck['id'], status: BrowserCompatibilityCheck['status'], reasonCode?: string): BrowserCompatibilityCheck =>
  ({id, status, ...(reasonCode ? {reasonCode} : {})});

describe('I4 trusted capability assessment and warning-only feature policy', () => {
  it('reports missing IndexedDB persistence and WhatsApp staging as warnings while remaining activation-eligible', async () => {
    const s = await setup();
    try {
      s.setChecks([check('indexeddb-indexes', 'passed'), check('indexeddb-transactions', 'passed'),
        check('service-worker', 'unsupported', 'SERVICE_WORKER_UNAVAILABLE')]);
      const result = await s.runner.verify({reference: s.reference, descriptor: s.descriptor, lease: s.lease});
      assert.equal(result.activationEligible, true);
      assert.equal(result.updatedPackageState, 'compatible');
      assert.equal(result.assessment?.status, 'ready-with-warnings');
      assert.ok(result.assessment?.warnings.some(w => w.code === 'SERVICE_WORKER_UNAVAILABLE'));
      assert.ok(result.assessment?.warnings.some(w => w.code === 'INDEXEDDB_RESTART_NOT_TESTED'));
      assert.ok(result.assessment?.warnings.some(w => w.code === 'STAGING_WHATSAPP_NOT_TESTED'));
      assert.deepEqual(s.counts(), {launchCount:1, stopCount:1});
      const record = (await s.packages.get(s.reference.providerId, s.reference.version))!;
      const report = await s.reports.readVerifiedReport(record);
      assert.ok(report);
      assert.equal(hashBrowserCompatibilityReport(report), record.compatibility?.reportSha256);
    } finally {s.clean();}
  });
  it('blocks V3 compatibility before spawn and releases the unused verification lease', async () => {
    const s = await setup();
    try {
      s.setSchemaVersion(3);
      const input = {reference: s.reference, descriptor: s.descriptor, lease: s.lease};
      const first = await s.runner.verify(input);
      assert.equal(first.activationEligible, false);
      assert.equal(first.updatedPackageState, 'installed');
      assert.equal(first.checks.find(c => c.id === 'runtime-launch')?.reasonCode, 'V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED');
      assert.equal((await s.runner.verify(input)).activationEligible, false);
      assert.deepEqual(s.counts(), {launchCount: 0, stopCount: 0});
    } finally {s.clean();}
  });
  it('rejects unknown manifest format without spawning', async () => {
    const s = await setup();
    try {
      s.setSchemaVersion(undefined);
      const result = await s.runner.verify(s);
      assert.equal(result.activationEligible, false);
      assert.equal(result.checks.find(c => c.id === 'runtime-launch')?.reasonCode, 'RUNTIME_LAUNCH_CONTRACT_UNCERTAIN');
      assert.deepEqual(s.counts(), {launchCount:0, stopCount:0});
    } finally {s.clean();}
  });
  it('rejects post-probe digest replacement even when both hashes look valid', async () => {
    const s = await setup();
    try {
      s.setDigestChanged();
      const result = await s.runner.verify(s);
      assert.equal(result.activationEligible, false);
      assert.equal(result.checks.find(c => c.id === 'binary-integrity')?.status, 'failed');
    } finally {s.clean();}
  });
  it('refuses compatibility when CDP ownership is lost', async () => {
    const s = await setup();
    try {
      s.setOwnershipFails();
      const result = await s.runner.verify(s);
      assert.equal(result.activationEligible, false);
      assert.equal(result.checks.find(c => c.id === 'cdp-transport')?.status, 'failed');
      assert.deepEqual(s.counts(), {launchCount:1, stopCount:1});
    } finally {s.clean();}
  });
  it('does not promote in-session storage and WhatsApp assertions to restart evidence', async () => {
    const s = await setup();
    try {
      s.setChecks([check('indexeddb-persistence','passed'), check('storage-persistence','passed'), check('whatsapp-session-restoration','passed')]);
      const result = await s.runner.verify(s);
      for (const id of ['indexeddb-persistence','storage-persistence','whatsapp-session-restoration'])
        assert.equal(result.checks.find(c => c.id === id)?.status, 'not-tested');
    } finally {s.clean();}
  });
  it('retains ephemerally configured browser with a clear profile-data-loss warning', async () => {
    const s = await setup('ephemeral');
    try {
      const result = await s.runner.verify({reference: s.reference, descriptor: s.descriptor, lease: s.lease});
      assert.equal(result.activationEligible, true);
      assert.ok(result.assessment?.warnings.some(w => w.code === 'EPHEMERAL_PROFILE_DATA_LOSS'));
    } finally {s.clean();}
  });
  it('blocks a verified binary if CDP launch fails; keeps artifacts installed', async () => {
    const s = await setup();
    try {
      s.setLaunchFails(true);
      const result = await s.runner.verify({reference: s.reference, descriptor: s.descriptor, lease: s.lease});
      assert.equal(result.activationEligible, false);
      assert.equal(result.updatedPackageState, 'installed');
      assert.ok(result.checks.find(c => c.id === 'cdp-transport')?.status === 'failed');
    } finally {s.clean();}
  });
  it('revokes compatibility after a previously certified runtime fails stop verification', async () => {
    const s = await setup();
    try {
      assert.equal((await s.runner.verify({reference:s.reference, descriptor:s.descriptor, lease:s.lease})).activationEligible, true);
      s.setStopFails(true);
      const revoked = await s.runner.verify({reference:s.reference, descriptor:s.descriptor, lease:s.lease});
      assert.equal(revoked.activationEligible, false);
      assert.equal(revoked.updatedPackageState, 'available');
      const record = (await s.packages.get(s.reference.providerId, s.reference.version))!;
      assert.equal(record.compatibility, undefined);
      assert.equal(await s.reports.readVerifiedReport(record), null);
      s.setStopFails(false);
      // Only explicit operator recovery after proving process/group absence may reclaim a retained lease.
      const retainedLease = path.join(s.root, 'verification-leases','obs-test','0.2.7.lease');
      assert.ok(fs.existsSync(retainedLease));
      await assert.rejects(()=>s.runner.verify({reference:s.reference, descriptor:s.descriptor, lease:s.lease}), /VERIFICATION_BUSY/);
      fs.rmSync(retainedLease, {recursive:true});
      const recovered = await s.runner.verify({reference:s.reference, descriptor:s.descriptor, lease:s.lease});
      assert.equal(recovered.activationEligible, true);
    } finally {s.clean();}
  });
  it('rejects report modification without the independent HMAC key', async () => {
    const s = await setup();
    try {
      const outcome = await s.runner.verify({reference:s.reference, descriptor:s.descriptor, lease:s.lease});
      const record = (await s.packages.get(s.reference.providerId, s.reference.version))!;
      const filename = path.join(s.root, 'trusted-compatibility', 'obs-test', '0.2.7', `${outcome.reportSha256}.json`);
      const raw = JSON.parse(fs.readFileSync(filename,'utf8'));
      raw.report.result.checks[0].status = 'failed';
      fs.writeFileSync(filename,JSON.stringify(raw));
      await assert.rejects(() => s.reports.readVerifiedReport(record), /REPORT_AUTH_FAILED/);
    } finally {s.clean();}
  });
  it('rejects a symlinked ancestor in the trusted evidence path', async () => {
    const s = await setup();
    try {
      await s.runner.verify({reference:s.reference, descriptor:s.descriptor, lease:s.lease});
      const record = (await s.packages.get(s.reference.providerId, s.reference.version))!;
      const parent = path.join(s.root, 'trusted-compatibility', 'obs-test');
      const renamed = parent + '-old';
      fs.renameSync(parent, renamed); fs.symlinkSync(renamed, parent, 'dir');
      await assert.rejects(() => s.reports.readVerifiedReport(record), /symlink/i);
    } finally {s.clean();}
  });
  it('invalidates previously signed reports after app or Puppeteer version changes', async () => {
    const s = await setup();
    try {
      await s.runner.verify({reference:s.reference, descriptor:s.descriptor, lease:s.lease});
      const record = (await s.packages.get(s.reference.providerId, s.reference.version))!;
      const other = new BrowserTrustedCompatibilityReportStore({root: s.root,
        hmacKey: Buffer.from('f'.repeat(64)),
        runtimeFingerprint: browserVerifierFingerprint({...environment, puppeteerVersion:'99.0.0'})});
      assert.equal(await other.readVerifiedReport(record), null);
    } finally {s.clean();}
  });
  it('blocks missing hard runtime proof even with all optional browser features passing', async () => {
    const s = await setup();
    try {
      s.setStopFails(true);
      s.setChecks([check('service-worker','passed'),check('indexeddb-indexes','passed'),check('indexeddb-transactions','passed')]);
      const result = await s.runner.verify({reference:s.reference, descriptor:s.descriptor, lease:s.lease});
      assert.equal(result.activationEligible,false);
      assert.equal(result.checks.find(c => c.id === 'runtime-safe-shutdown')?.status,'failed');
    } finally{s.clean();}
  });
  it('rejects verifier environment revisions without explicit recertification', async () => {
    const s = await setup();
    try {
      await s.runner.verify({reference:s.reference, descriptor:s.descriptor, lease:s.lease});
      const record = (await s.packages.get(s.reference.providerId, s.reference.version))!;
      const report = (await s.reports.readVerifiedReport(record))!;
      const policy = new BrowserCompatibilityPolicy({acceptedVerifiers:[report.result.verifierVersion],
        currentWhatsAppWebJsVersion:'1.34.8', expectedRuntimeFingerprint:'d'.repeat(64),
        now:()=>Date.parse('2026-11-23T11:00:00Z')});
      assert.throws(()=>policy.assess(record,report), (error: unknown) =>
        error instanceof BrowserCompatibilityGateError && error.code === 'RUNTIME_FINGERPRINT_MISMATCH');
    } finally{s.clean();}
  });
  it('provides a safe administrative read model with feature warnings and report expiration', async () => {
    const s = await setup();
    try {
      await s.runner.verify({reference:s.reference, descriptor:s.descriptor, lease:s.lease});
      const record = (await s.packages.get(s.reference.providerId, s.reference.version))!;
      const reader = new BrowserCompatibilityStatusReader(s.reports,
        new BrowserCompatibilityPolicy({acceptedVerifiers:['openwa-i4-probe-v2'],
          currentWhatsAppWebJsVersion:'1.34.8', expectedRuntimeFingerprint:browserVerifierFingerprint(environment),
          now:()=>Date.parse('2026-11-23T11:00:00Z')}));
      const current = await reader.describe(record);
      assert.equal(current.status,'runnable-with-warnings');
      assert.ok(current.assessment?.warnings.length);
      const expired = new BrowserCompatibilityStatusReader(s.reports,
        new BrowserCompatibilityPolicy({acceptedVerifiers:['openwa-i4-probe-v2'],
          currentWhatsAppWebJsVersion:'1.34.8', expectedRuntimeFingerprint:browserVerifierFingerprint(environment),
          now:()=>Date.parse('2026-11-25T11:00:00Z')}));
      assert.equal((await expired.describe(record)).status,'assessment-expired');
    } finally{s.clean();}
  });

  it('rejects invalid versions and unknown runtime dependency identity', () => {
    assert.throws(()=>browserVerifierFingerprint({...environment, applicationBuild:'unknown'}), /actual pinned/);
    assert.throws(()=>browserVerifierFingerprint({...environment, puppeteerVersion:'24.1.0; rm -rf'}), /actual pinned/);
  });
  it('rejects malformed optional reason codes instead of leaking raw exception strings', async () => {
    const s = await setup();
    try {
      s.setChecks([check('service-worker','failed','https://secret/token')]);
      const result = await s.runner.verify({reference:s.reference, descriptor:s.descriptor, lease:s.lease});
      assert.equal(result.activationEligible,true);
      assert.ok(result.assessment?.warnings.some(w => w.checkId==='service-worker' && w.status==='not-tested'));
    } finally{s.clean();}
  });
});
