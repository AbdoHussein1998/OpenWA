import { ChromiumRuntimeProvider } from '../providers/chromium-direct/chromium-runtime.provider';
import { BrowserPlatformError } from '../contracts/browser-runtime-error';
import type { BrowserInterface } from '../interfaces/browser.interface';
import type { BrowserLaunchRequest } from '../contracts/browser-runtime-provider';

function request(provider: ChromiumRuntimeProvider): BrowserLaunchRequest {
  return {
    sessionId: 'session-1',
    reference: provider.descriptor.reference,
    ownerToken: 'private-lease-token',
    profile: {
      sessionId: 'session-1', reference: provider.descriptor.reference,
      strategyKind: 'chromium-user-data-dir', storagePath: '/tmp/legacy-user-data', persistent: true,
    },
    headless: true,
    executable: { executablePath: '/usr/bin/chromium', strictExecutablePath: true },
  };
}

describe('Shared direct browser runtime provider', () => {
  it('maps V1 to a direct launch plan without launching, locking, or generating session flags', async () => {
    const resolveExecutablePath = jest.fn().mockResolvedValue('/usr/bin/chromium');
    const getBrowserSpecificArgs = jest.fn(() => ['--no-first-run']);
    const driver: BrowserInterface = {
      type: 'chromium', resolveExecutablePath, getBrowserSpecificArgs,
      matchesExecutable: () => true,
    };
    const adapter = new ChromiumRuntimeProvider(driver, { displayName: 'Chromium', source: 'built-in' });
    const launchRequest = request(adapter);

    expect(adapter.descriptor.runtimeKind).toBe('chromium-direct');
    expect(adapter.descriptor.profileKind).toBe('chromium-user-data-dir');
    expect(adapter.descriptor.declaredCapabilities).toEqual([]);
    expect(adapter.descriptor.supportedPlatforms).toEqual([]);
    expect(Object.isFrozen(adapter.descriptor)).toBe(true);
    expect(Object.isFrozen(adapter.descriptor.reference)).toBe(true);
    const prepared = await adapter.prepare(launchRequest);
    expect(resolveExecutablePath).toHaveBeenCalledTimes(1);
    expect(resolveExecutablePath).toHaveBeenCalledWith(launchRequest.executable);
    expect(getBrowserSpecificArgs).toHaveBeenCalledTimes(1);
    expect(prepared).toEqual({
      kind: 'chromium-direct', executablePath: '/usr/bin/chromium', vendorArgs: ['--no-first-run'],
    });
    expect(Object.isFrozen(prepared)).toBe(true);
    if (prepared.kind !== 'chromium-direct') throw new Error('V1 must be a direct provider');
    expect(Object.isFrozen(prepared.vendorArgs)).toBe(true);
    expect(prepared.vendorArgs.join(' ')).not.toContain('private-lease-token');
    expect(prepared.vendorArgs.join(' ')).not.toContain('--user-data-dir');
  });

  it('rejects mismatched IDs, origin and versions before resolving a binary', async () => {
    const resolveExecutablePath = jest.fn().mockResolvedValue('/usr/bin/brave');
    const driver: BrowserInterface = {
      type: 'brave', resolveExecutablePath, getBrowserSpecificArgs: () => [],
      matchesExecutable: () => true,
    };
    const adapter = new ChromiumRuntimeProvider(driver, { displayName: 'Brave', source: 'built-in' });
    const base = request(adapter);
    for (const reference of [
      { ...base.reference, providerId: 'other' },
      { ...base.reference, version: '6.0.0' },
      { ...base.reference, origin: 'installed-package' as const },
    ]) {
      await expect(adapter.prepare({ ...base, reference })).rejects.toMatchObject({
        code: 'PROVIDER_VERSION_MISMATCH',
      });
    }
    expect(resolveExecutablePath).not.toHaveBeenCalled();
  });

  it('marks legacy manifests as unversioned instead of claiming an installed binary version', () => {
    const driver: BrowserInterface = {
      type: 'custom-browser',
      resolveExecutablePath: async () => '/tmp/custom-browser',
      getBrowserSpecificArgs: () => [],
      matchesExecutable: () => false,
    };
    const adapter = new ChromiumRuntimeProvider(driver, {
      displayName: 'Custom Browser', source: 'installed',
      supportedPlatforms: [{ os: 'linux', arch: 'any' }],
    });
    expect(adapter.descriptor.reference).toEqual({
      providerId: 'custom-browser', version: 'unversioned-v1', origin: 'legacy-v1-manifest',
    });
    expect(adapter.descriptor.supportedPlatforms).toEqual([{ os: 'linux', arch: 'any' }]);
    expect(Object.isFrozen(adapter.descriptor.supportedPlatforms[0])).toBe(true);
    expect(adapter.descriptor.declaredCapabilities).toHaveLength(0);
  });

  it('keeps platform error messages secret-free', () => {
    const error = new BrowserPlatformError('CDP_UNAVAILABLE', 'custom-browser');
    expect(error.code).toBe('CDP_UNAVAILABLE');
    expect(error.message).not.toContain('ws://');
    expect(error.message).not.toContain('private');
  });
});
