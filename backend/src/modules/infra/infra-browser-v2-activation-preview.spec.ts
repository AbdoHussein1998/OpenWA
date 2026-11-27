import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NotFoundException } from '@nestjs/common';
import type { BrowserPackageStore } from '../../engine/browser/package-store/browser-package-store';
import type { BrowserPackageRecord } from '../../engine/browser/package-store/browser-package-metadata';
import type { BrowserPackageInstallJobs } from '../../engine/browser/package-install/browser-install-job.coordinator';
import type { BrowserInstalledArtifactService } from '../../engine/browser/dependencies/browser-installed-artifact.service';
import type { BrowserV2ReadinessProjection } from '../../engine/browser/compatibility/browser-v2-readiness-projection';
import { InfraBrowserV2PackagesService } from './infra-browser-v2-packages.service';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-preview-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
const sha = 'd'.repeat(64);
function testRecord(revision = 4): BrowserPackageRecord {
  return { schemaVersion: 2, reference: {providerId: 'obs-test', version: '1.2.3',
    origin: 'installed-package', artifactSha256: sha}, revision,
    state: 'compatible', runtimeKind: 'managed-cdp', profileKind: 'isolated-volume',
    installDirectory: '/private/signed', availabilityProbeId: 'probe-1',
    createdAt: '2026-11-23T00:00:00Z', updatedAt: '2026-11-23T00:00:00Z',
  };
}
function make(overrides: {record?: BrowserPackageRecord | null; next?: BrowserPackageRecord | null;
  ready?: boolean; hostRunnable?: boolean; missingContract?: boolean} = {}) {
  const record = overrides.record === undefined ? testRecord() : overrides.record;
  let getCount = 0;
  const packages = {get: jest.fn().mockImplementation(async () => {
    getCount++;
    return getCount > 2 && 'next' in overrides ? overrides.next : record;
  })} as unknown as BrowserPackageStore;
  const host = { ...(overrides.missingContract ? {} : { getLaunchContract: jest.fn().mockResolvedValue({ kind: 'legacy-chromium-v2' }) }), inspect: jest.fn().mockResolvedValue({runnableOnHost: overrides.hostRunnable ?? true, findings: []})} as unknown as BrowserInstalledArtifactService;
  const readiness = {view: jest.fn().mockImplementation(async () => ({providerId: 'obs-test',version:'1.2.3',
    status:'ready-with-warnings', securityReadiness: overrides.ready ?? true,
    reasonCode: 'REPORT_NOT_TRUSTED', warnings: [{code:'INDEXEDDB_UNSUPPORTED', checkId:'indexeddb-persistence',
      status:'unsupported', consequence:'WhatsApp may require QR re-pairing.'}],
    trustedReportAvailable:true, activationEligible:false}))} as unknown as BrowserV2ReadinessProjection;
  return {service: new InfraBrowserV2PackagesService({ repository: { directory: path.join(root, 'jobs') } } as BrowserPackageInstallJobs,
    packages, undefined, host, readiness), host, readiness};
}

describe('I5 continuation: exact-version preview is read only', () => {
  it('can render trusted warnings but never claims activation capability', async () => {
    const {service} = make();
    const report = await service.compatibility('obs-test','1.2.3');
    expect(report.securityReadiness).toBe(true);
    expect(report.activationEligible).toBe(false);
    const preview = await service.activationPreview('obs-test', '1.2.3');
    expect(preview.hostRunnable).toBe(true);
    expect(preview.mayActivate).toBe(false);
    expect(preview.noSessionsChanged).toBe(true);
    expect(preview.blockers).toContain('VERSIONED_RUNTIME_NOT_ENABLED');
    expect(preview.warnings.map(w => w.code)).toContain('INDEXEDDB_UNSUPPORTED');
  });
  it('never interprets a failed security report as a feature-only warning', async () => {
    const {service} = make({ready:false});
    const preview = await service.activationPreview('obs-test','1.2.3');
    expect(preview.blockers).toContain('REPORT_NOT_TRUSTED');
    expect(preview.mayActivate).toBe(false);
  });
  it('detects concurrent metadata replacement before reporting a coherent preview', async () => {
    const {service} = make({next: testRecord(5)});
    const preview = await service.activationPreview('obs-test','1.2.3');
    expect(preview.blockers).toContain('PACKAGE_CHANGED_DURING_PREVIEW');
  });
  it('blocks when the verified launch contract cannot be resolved', async () => {
    const {service} = make({missingContract: true});
    const preview = await service.activationPreview('obs-test', '1.2.3');
    expect(preview.blockers).toContain('VERIFIED_LAUNCH_CONTRACT_NOT_AVAILABLE');
    expect(preview.mayActivate).toBe(false);
  });
  it('rejects absent versions and never manufactures readiness', async () => {
    const {service} = make({record: null});
    await expect(service.activationPreview('obs-test','1.2.3')).rejects.toBeInstanceOf(NotFoundException);
  });
  it('advertises read-only preview but not versioned activation', () => {
    const {service} = make();
    const c = service.capabilities();
    expect(c.activationPreviewEnabled).toBe(true);
    expect(c.versionedActivationEnabled).toBe(false);
    expect(c.disableOrRemoveEnabled).toBe(false);
    expect(c.trustedCompatibilityReportsEnabled).toBe(true);
  });
});
