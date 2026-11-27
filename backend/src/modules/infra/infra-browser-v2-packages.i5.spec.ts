import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BadRequestException, ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { BrowserInstalledArtifactService } from '../../engine/browser/dependencies/browser-installed-artifact.service';
import type { BrowserCompatibilityRunner } from '../../engine/browser/compatibility/browser-compatibility-runner';
import type { BrowserInstallJob } from '../../engine/browser/package-store/browser-install-job';
import type { BrowserPackageStore } from '../../engine/browser/package-store/browser-package-store';
import type { BrowserPackageRecord } from '../../engine/browser/package-store/browser-package-metadata';
import type { BrowserPackageInstallJobs } from '../../engine/browser/package-install/browser-install-job.coordinator';
import { InfraBrowserV2PackagesService } from './infra-browser-v2-packages.service';

const signedRecord = {
  reference: { origin: 'installed-package', providerId: 'obscura', version: '1.2.3', artifactSha256: 'a'.repeat(64) },
  state: 'compatible', compatibility: {
    reportSha256: 'b'.repeat(64), checkedAt: '2026-11-23T00:00:00.000Z', verifierVersion: 'openwa-i4-probe-v1',
  },
} as unknown as BrowserPackageRecord;

/** No test certificate is manufactured by I5. Only I4's trusted reader may assert readiness. */
describe('I5 V2 admin capability and compatibility read models', () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-settings-i5-')); });
  const originalFlag = process.env.BROWSER_PLUGIN_V2_INSTALL_ENABLED;
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    if (originalFlag === undefined) delete process.env.BROWSER_PLUGIN_V2_INSTALL_ENABLED;
    else process.env.BROWSER_PLUGIN_V2_INSTALL_ENABLED = originalFlag;
  });

  const makeService = (record: BrowserPackageRecord | null) => new InfraBrowserV2PackagesService(
    { repository: { directory: path.join(root, 'jobs') } } as BrowserPackageInstallJobs,
    { get: jest.fn().mockResolvedValue(record) } as unknown as BrowserPackageStore,
  );

  it('honors explicit installation disable and never claims production activation', () => {
    process.env.BROWSER_PLUGIN_V2_INSTALL_ENABLED = 'false';
    const capabilities = makeService(null).capabilities();
    expect(capabilities.installationEnabled).toBe(false);
    expect(capabilities.compatibilityVerificationEnabled).toBe(false);
    expect(capabilities.versionedActivationEnabled).toBe(false);
    expect(capabilities.optionalFeaturePolicy).toBe('warn-only');
    expect(capabilities.maxSignedZipBytes).toBe(1536 * 1024 * 1024);
    expect(capabilities.supportedPluginSchemaVersions).toEqual([3]);
    expect(capabilities.v3Runtime.productionLauncherAvailable).toBe(false);
    expect(capabilities.v3Runtime.compatibilityProbeAvailable).toBe(false);
    expect(capabilities.v3Runtime.protectedCdpRelayAvailable).toBe(false);
    expect(capabilities.unifiedUploadEnabled).toBe(false);
    expect(capabilities.unifiedUploadPlatformBlocker).toBe(process.platform === 'win32' ? 'UPLOAD_SPOOL_WINDOWS_ACL_NOT_CERTIFIED' : null);
    expect(capabilities.maxUnifiedZipBytes).toBe(capabilities.maxSignedZipBytes);
    expect(capabilities.maxUnifiedRequestBytes).toBe(capabilities.maxUnifiedZipBytes + 64 * 1024);
    expect(capabilities.unifiedUploadRequiresContentLength).toBe(true);
    expect(capabilities.unifiedUploadSlots).toBeGreaterThanOrEqual(1);
    expect(capabilities.unifiedUploadSlots).toBeLessThanOrEqual(4);
    expect(capabilities).not.toHaveProperty('streamUploadV3Enabled');
    expect(capabilities).not.toHaveProperty('maxStreamV3ZipBytes');
  });

  it('defaults to inert installation without an environment flag', () => {
    delete process.env.BROWSER_PLUGIN_V2_INSTALL_ENABLED;
    expect(makeService(null).capabilities().installationEnabled).toBe(true);
    expect(makeService(null).capabilities().versionedActivationEnabled).toBe(false);
  });

  it('enabled installation does not imply trusted report availability or activation', () => {
    process.env.BROWSER_PLUGIN_V2_INSTALL_ENABLED = 'true';
    const capabilities = makeService(null).capabilities();
    expect(capabilities.installationEnabled).toBe(true);
    expect(capabilities.unifiedUploadEnabled).toBe(process.platform !== 'win32');
    expect(capabilities.unifiedUploadPlatformBlocker).toBe(process.platform === 'win32' ? 'UPLOAD_SPOOL_WINDOWS_ACL_NOT_CERTIFIED' : null);
    expect(capabilities.versionedActivationEnabled).toBe(false);
    expect(capabilities.trustedCompatibilityReportsEnabled).toBe(false);
  });

  it('treats existing report metadata as unverified rather than runnable', async () => {
    const result = await makeService(signedRecord).compatibility('obscura', '1.2.3');
    expect(result.recordedEvidence).toBe(true);
    expect(result.trustedReportAvailable).toBe(false);
    expect(result.activationEligible).toBe(false);
    expect(result.status).toBe('verification-not-configured');
  });

  it('does not expose a nonexistent package as a valid compatibility report', async () => {
    await expect(makeService(null).compatibility('obscura', '1.2.3')).rejects.toBeInstanceOf(NotFoundException);
  });
});


describe('Phase 6 installation API', () => {
  const now = new Date().toISOString();
  const job: BrowserInstallJob = {
    id: '11111111-1111-1111-1111-111111111111',
    package: { providerId: 'obscura', version: '1.2.3', artifactSha256: 'a'.repeat(64),
      runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' },
    state: 'blocked', revision: 10, progressPercent: 100, createdAt: now, updatedAt: now,
    artifactPublished: true, readiness: { hostRunnable: true, declaredProxyMode: 'none',
      verifiedNetworkSupport: 'unknown', nativeProbe: 'not-run', blockers: ['V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED'], registryGeneration: 2 },
  };
  it('projects terminal blocked separately from artifact publication and activation', async () => {
    const jobs = { getJob: async () => job } as unknown as BrowserPackageInstallJobs;
    const service = new InfraBrowserV2PackagesService(jobs, {} as BrowserPackageStore);
    expect(await service.status(job.id)).toMatchObject({ state: 'blocked', terminal: true,
      artifactPublished: true, activationReady: false, readiness: job.readiness });
  });
  it('does not report historical complete jobs as activation-ready', async () => {
    const { artifactPublished: _published, readiness: _readiness, ...base } = job;
    const jobs = { getJob: async () => ({ ...base, state: 'complete' }) } as unknown as BrowserPackageInstallJobs;
    const service = new InfraBrowserV2PackagesService(jobs, {} as BrowserPackageStore);
    expect(await service.status(job.id)).toMatchObject({ terminal: true, artifactPublished: true, activationReady: false });
  });
  it('refuses a manual V3 native probe while host isolation is uncertified', async () => {
    const previous = process.env.BROWSER_V2_VERIFICATION_ENABLED;
    process.env.BROWSER_V2_VERIFICATION_ENABLED = 'true';
    try {
      const verify = jest.fn();
      const service = new InfraBrowserV2PackagesService({} as BrowserPackageInstallJobs,
        { get: async () => ({ ...signedRecord, runtimeKind: 'managed-cdp' }) } as unknown as BrowserPackageStore,
        undefined, { getLaunchContract: async () => ({ kind: 'standard-adapter-v1', proxyMode: 'none' }) } as unknown as BrowserInstalledArtifactService,
        undefined, { verify } as unknown as BrowserCompatibilityRunner);
      await expect(service.verify('obscura', '1.2.3')).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(verify).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.BROWSER_V2_VERIFICATION_ENABLED;
      else process.env.BROWSER_V2_VERIFICATION_ENABLED = previous;
    }
  });
});


describe('Phase 5 exact V3 static readiness recheck', () => {
  const pin = signedRecord.reference;
  const record = { ...signedRecord, revision: 4, state: 'installed' as const };
  function make(after = record) {
    const get = jest.fn().mockResolvedValueOnce(record).mockResolvedValue(after);
    const inspectNativeV3LaunchInputs = jest.fn().mockResolvedValue({
      receipt: { manifestSchemaVersion: 3, reference: pin, manifestSha256: 'b'.repeat(64),
        entrypointSha256: 'c'.repeat(64), runnableOnHost: true, findings: [], testedAt: '2026-11-26T00:00:00Z',
        entrypointPath: '/private/entrypoint' },
      launchContract: { kind: 'standard-adapter-v1', proxyMode: 'none' },
    });
    const service = new InfraBrowserV2PackagesService({} as BrowserPackageInstallJobs,
      { get } as unknown as BrowserPackageStore, undefined,
      { inspectNativeV3LaunchInputs } as unknown as BrowserInstalledArtifactService);
    return { service, get, inspectNativeV3LaunchInputs };
  }
  it('returns current blockers without launching or writing a job', async () => {
    const { service, inspectNativeV3LaunchInputs } = make();
    const result = await service.recheckV3(pin.providerId, pin.version, pin.artifactSha256);
    expect(result).toMatchObject({ state: 'blocked', packageState: 'installed', activationEligible: false,
      noSessionsChanged: true, readiness: { nativeProbe: 'not-run', hostRunnable: true } });
    expect(result.readiness.blockers).toContain('V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED');
    expect(JSON.stringify(result)).not.toContain('/private/');
    expect(inspectNativeV3LaunchInputs).toHaveBeenCalledTimes(1);
  });
  it('rejects malformed or mismatched requested artifact hashes before inspection', async () => {
    const { service, inspectNativeV3LaunchInputs } = make();
    await expect(service.recheckV3(pin.providerId, pin.version, 'bad')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.recheckV3(pin.providerId, pin.version, 'd'.repeat(64))).rejects.toBeInstanceOf(ConflictException);
    expect(inspectNativeV3LaunchInputs).not.toHaveBeenCalled();
  });
  it('rejects a changed revision instead of returning stale evidence', async () => {
    const { service } = make({ ...record, revision: 5 });
    await expect(service.recheckV3(pin.providerId, pin.version, pin.artifactSha256)).rejects.toBeInstanceOf(ConflictException);
  });
});
