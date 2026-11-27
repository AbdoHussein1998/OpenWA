import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ExecutionContext, RequestMethod, ServiceUnavailableException } from '@nestjs/common';
import { BrowserPluginUploadAdmissionGuard, InfraBrowserV2PackagesController } from './infra-browser-v2-packages.controller';
import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { BROWSER_PLUGIN_UPLOAD_PATH, createBrowserUploadAdmission } from '../../config/browser-upload-admission';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import { REQUIRED_ROLE_KEY, UNSCOPED_KEY } from '../auth/decorators/auth.decorators';
import { BrowserV3UploadSpool, BrowserV3UploadStorage } from '../../engine/browser/package-install/browser-v3-upload-spool';
import type { InfraBrowserV2PackagesService } from './infra-browser-v2-packages.service';

describe('Single V3 admin upload route', () => {
  const receipt = { path: '/private/upload.zip', spoolSlot: '/private/slot-0.lock', spoolToken: 'token', size: 24 };
  const request = {} as Request;
  afterEach(() => jest.restoreAllMocks());
  function setup() {
    const packages = { installFile: jest.fn().mockResolvedValue({ id: 'job-1' }),
      installCatalog: jest.fn().mockResolvedValue({ id: 'catalog-job' }),
      catalog: jest.fn().mockReturnValue([]) };
    const ownership = jest.spyOn(BrowserV3UploadStorage.prototype, 'takeOwnership').mockReturnValue(receipt);
    const release = jest.spyOn(BrowserV3UploadSpool.prototype, 'release').mockImplementation(() => undefined);
    return { packages, release, ownership, controller: new InfraBrowserV2PackagesController(packages as unknown as InfraBrowserV2PackagesService) };
  }
  it('registers one upload route with ADMIN and unscoped protection', () => {
    const prototype = InfraBrowserV2PackagesController.prototype;
    expect(Reflect.getMetadata(PATH_METADATA, InfraBrowserV2PackagesController)).toBe('infra/browsers/plugins');
    expect(Reflect.getMetadata(UNSCOPED_KEY, InfraBrowserV2PackagesController)).toBe(true);
    expect(Reflect.getMetadata(REQUIRED_ROLE_KEY, prototype.install)).toBe(ApiKeyRole.ADMIN);
    expect(Reflect.getMetadata(METHOD_METADATA, prototype.install)).toBe(RequestMethod.POST);
    expect(Reflect.getMetadata(PATH_METADATA, prototype.install)).toBe('install');
    expect(Reflect.getMetadata(GUARDS_METADATA, prototype.install)).toContain(BrowserPluginUploadAdmissionGuard);
    const paths = Object.getOwnPropertyNames(prototype).filter(name => name !== 'constructor')
      .map(name => Reflect.getMetadata(PATH_METADATA, (prototype as unknown as Record<string, Function>)[name]));
    expect(paths).not.toContain('install/large');
    expect(paths).not.toContain('install/preview');
    expect(paths).not.toContain('install/confirm');
    expect(paths.filter(path => path === 'install')).toHaveLength(1);
  });
  it('returns the existing job envelope and releases the private spool', async () => {
    const { controller, packages, release } = setup();
    expect(await controller.install(receipt, 'request-001', request)).toEqual({ kind: 'package', id: 'job-1' });
    expect(packages.installFile.mock.calls).toEqual([[receipt.path, 'request-001']]);
    expect(release).toHaveBeenCalledWith(receipt.path, receipt.spoolSlot, receipt.spoolToken);
    expect(release).toHaveBeenCalledTimes(1);
  });
  it('releases the spool even when the package service rejects content', async () => {
    const { controller, packages, release } = setup();
    packages.installFile.mockRejectedValue(new Error('LEGACY_PLUGIN_FORMAT_UNSUPPORTED'));
    await expect(controller.install(receipt, undefined, request)).rejects.toThrow('LEGACY_PLUGIN_FORMAT_UNSUPPORTED');
    expect(release).toHaveBeenCalledWith(receipt.path, receipt.spoolSlot, receipt.spoolToken);
  });
  it('does not mask a durable job or original error when spool cleanup fails', async () => {
    const { controller, packages, release } = setup();
    release.mockImplementation(() => { throw new Error('disk error'); });
    expect(await controller.install(receipt, 'request-001', request)).toEqual({ kind: 'package', id: 'job-1' });
    packages.installFile.mockRejectedValue(new Error('PUBLISHER_UNTRUSTED'));
    await expect(controller.install(receipt, undefined, request)).rejects.toThrow('PUBLISHER_UNTRUSTED');
  });
  it('rejects a receipt which is no longer owned by this HTTP request', async () => {
    const { controller, packages, ownership } = setup();
    ownership.mockImplementation(() => { throw new Error('stale receipt'); });
    await expect(controller.install(receipt, undefined, request)).rejects.toThrow();
    expect(packages.installFile).not.toHaveBeenCalled();
  });
  it('does not forward a path without a complete private spool receipt', async () => {
    const { controller, packages, release } = setup();
    packages.installFile.mockRejectedValue(new Error('BUNDLE_REQUIRED'));
    await expect(controller.install({ path: receipt.path }, 'request-002')).rejects.toThrow('BUNDLE_REQUIRED');
    expect(packages.installFile).toHaveBeenCalledWith(undefined, 'request-002');
    expect(release).not.toHaveBeenCalled();
  });
  it('keeps approved-catalog submission separate from multipart upload', async () => {
    const { controller, packages, release } = setup();
    expect(await controller.installCatalog({ catalogId: 'approved-release' }, 'request-003')).toEqual({ id: 'catalog-job' });
    expect(packages.installCatalog).toHaveBeenCalledWith('approved-release', 'request-003');
    expect(packages.installFile).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it('protects separate publisher enrollment and catalog discovery with ADMIN role', () => {
    const p = InfraBrowserV2PackagesController.prototype;
    for (const [fn, route, method] of [[p.enrollPublisher, 'publishers', RequestMethod.POST],
      [p.catalog, 'catalog', RequestMethod.GET]] as const) {
      expect(Reflect.getMetadata(PATH_METADATA, fn)).toBe(route);
      expect(Reflect.getMetadata(METHOD_METADATA, fn)).toBe(method);
      expect(Reflect.getMetadata(REQUIRED_ROLE_KEY, fn)).toBe(ApiKeyRole.ADMIN);
    }
  });
});


describe('Upload route admission guard', () => {
  it('requires the dedicated admission reservation and checks installation settings before storage', () => {
    const settings = jest.fn().mockReturnValue({ installationEnabled: true });
    const guard = new BrowserPluginUploadAdmissionGuard({ installationSettings: settings } as unknown as InfraBrowserV2PackagesService);
    const req = Object.assign(new EventEmitter(), {
      method: 'POST', originalUrl: BROWSER_PLUGIN_UPLOAD_PATH, complete: true,
      headers: { 'content-type': 'multipart/form-data; boundary=abc', 'content-length': '1024' },
    }) as unknown as Request;
    const res = Object.assign(new EventEmitter(), { set: jest.fn() }) as unknown as Response;
    const context = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
    expect(() => guard.canActivate(context)).toThrow(ServiceUnavailableException);
    expect(settings).not.toHaveBeenCalled();
    const policy = createBrowserUploadAdmission({ maxZipBytes: 1024, slots: 1, requestTimeoutMs: 300000, platformSupported: true });
    policy.middleware(req, res, jest.fn());
    expect(guard.canActivate(context)).toBe(true);
    settings.mockReturnValue({ installationEnabled: false });
    expect(() => guard.canActivate(context)).toThrow(ServiceUnavailableException);
    res.emit('finish');
    expect(policy.activeRequests()).toBe(0);
  });
});
