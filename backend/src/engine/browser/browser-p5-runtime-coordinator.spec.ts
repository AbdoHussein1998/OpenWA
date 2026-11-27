import { normalizeLegacyNetwork } from '../network/effective-network-config';
import { BrowserRuntimeCoordinator } from './browser-runtime-coordinator';
import { ChromiumRuntimeProvider } from './providers/chromium-direct/chromium-runtime.provider';
import { BrowserPlatformError, type BrowserRuntimeProvider } from './contracts';
import type { BrowserInterface } from './interfaces/browser.interface';

const sessionId = 'p5-session';
const input = {
  sessionId,
  profilePath: '/persisted/brave-profiles/p5-session',
  leaseToken: 'test-lease-1',
  headless: true,
  configuredArgs: ['--no-sandbox', '--al-hakim-session=forged', '--user-data-dir', '/wrong'],
  protocolTimeoutMs: 50_000,
  executable: { executablePath: '/custom/brave', strictExecutablePath: true },
};

function makeDriver(args: string[] = ['--disable-gpu']): BrowserInterface {
  return {
    type: 'brave',
    resolveExecutablePath: jest.fn(async () => '/resolved/brave'),
    getBrowserSpecificArgs: jest.fn(() => args),
    matchesExecutable: () => true,
  };
}
function coordinator(driver: BrowserInterface): BrowserRuntimeCoordinator {
  return new BrowserRuntimeCoordinator(new ChromiumRuntimeProvider(driver, {
    displayName: 'Brave', source: 'built-in',
  }));
}

describe('P5 direct launch coordinator', () => {
  it('passes explicit network intent into provider preparation and owns credential-free argv', async () => {
    const provider = new ChromiumRuntimeProvider(makeDriver(), { displayName: 'Brave', source: 'built-in' });
    const prepare = jest.spyOn(provider, 'prepare');
    const network = normalizeLegacyNetwork({ proxyUrl: 'http://u:secret@proxy:8080' });
    const launch = await new BrowserRuntimeCoordinator(provider).prepareDirectLaunch({ ...input, network });
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ network }));
    expect(launch.puppeteer.args).toContain('--proxy-server=http://proxy:8080');
    expect(launch.puppeteer.args.join(' ')).not.toContain('secret');
  });

  it('rejects conflicting proxy flags and unsupported authentication', async () => {
    const direct = normalizeLegacyNetwork({});
    await expect(coordinator(makeDriver(['--no-proxy-server'])).prepareDirectLaunch({ ...input, network: direct }))
      .rejects.toMatchObject({ code: 'BROWSER_PREPARATION_FAILED' });
    await expect(coordinator(makeDriver()).prepareDirectLaunch({ ...input, network: direct, configuredArgs: ['--proxy-server=http://other'] }))
      .rejects.toMatchObject({ code: 'PROXY_ROUTING_UNSUPPORTED' });
    const socks = normalizeLegacyNetwork({ proxyUrl: 'socks5://user:secret@proxy:1080' });
    await expect(coordinator(makeDriver()).prepareDirectLaunch({ ...input, network: socks }))
      .rejects.toMatchObject({ code: 'PROXY_AUTHENTICATION_UNSUPPORTED' });
  });

  it('removes inherited proxy settings from the child environment only', async () => {
    const original = process.env.HTTP_PROXY;
    process.env.HTTP_PROXY = 'http://fixture.invalid:8080';
    try {
      const network = normalizeLegacyNetwork({ proxyUrl: 'http://proxy:8080' });
      const launch = await coordinator(makeDriver()).prepareDirectLaunch({ ...input, network });
      expect(launch.puppeteer.env).toBeDefined();
      expect(launch.puppeteer.env).not.toHaveProperty('HTTP_PROXY');
      expect(process.env.HTTP_PROXY).toBe('http://fixture.invalid:8080');
      await expect(coordinator(makeDriver()).prepareDirectLaunch({
        ...input, network, configuredArgs: ['--host-resolver-rules=MAP * 127.0.0.1'],
      })).rejects.toMatchObject({ code: 'PROXY_ROUTING_UNSUPPORTED' });
    } finally {
      if (original === undefined) delete process.env.HTTP_PROXY;
      else process.env.HTTP_PROXY = original;
    }
  });

  it('preserves the legacy Puppeteer options, strict executable provenance and ownership flags', async () => {
    const driver = makeDriver();
    const launch = await coordinator(driver).prepareDirectLaunch(input);
    expect(driver.resolveExecutablePath).toHaveBeenCalledWith(input.executable);
    expect(launch).toEqual({
      kind: 'chromium-direct',
      executablePath: '/resolved/brave',
      puppeteer: {
        headless: true,
        args: [
          '--no-sandbox', '--disable-gpu',
          '--al-hakim-session=p5-session', '--al-hakim-lease=test-lease-1',
        ],
        handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
        userDataDir: '/persisted/brave-profiles/p5-session',
        executablePath: '/resolved/brave',
        protocolTimeout: 50_000,
      },
    });
    expect(input.configuredArgs).toEqual([
      '--no-sandbox', '--al-hakim-session=forged', '--user-data-dir', '/wrong',
    ]);
  });

  it.each([undefined, 0, -1, Number.POSITIVE_INFINITY, 2 ** 31, NaN])(
    'omits invalid protocol timeout %s', async (protocolTimeoutMs: number | undefined) => {
      const launch = await coordinator(makeDriver()).prepareDirectLaunch({ ...input, protocolTimeoutMs });
      expect(launch.puppeteer).not.toHaveProperty('protocolTimeout');
    },
  );

  it('rejects vendor attempts to forge lease or profile flags', async () => {
    const driver = makeDriver(['--al-hakim-lease=evil']);
    await expect(coordinator(driver).prepareDirectLaunch(input)).rejects.toMatchObject({ code: 'BROWSER_PREPARATION_FAILED' });
  });

  it('rejects missing lease before invoking the provider', async () => {
    const driver = makeDriver();
    await expect(coordinator(driver).prepareDirectLaunch({ ...input, leaseToken: '' }))
      .rejects.toThrow(/lease missing/i);
    expect(driver.resolveExecutablePath).not.toHaveBeenCalled();
  });

  it('does not resolve a managed-CDP provider, allocate a profile or launch a process', async () => {
    const direct = new ChromiumRuntimeProvider(makeDriver(), { displayName: 'Brave', source: 'built-in' });
    const prepare = jest.fn();
    const provider: BrowserRuntimeProvider = {
      descriptor: { ...direct.descriptor, runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' },
      prepare,
    };
    const runtime = new BrowserRuntimeCoordinator(provider);
    expect(() => runtime.assertDirectRuntimeSupported()).toThrow(BrowserPlatformError);
    await expect(runtime.prepareDirectLaunch(input)).rejects.toMatchObject({ code: 'RUNTIME_UNSUPPORTED' });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('rejects versioned installed packages before invoking direct launch/Puppeteer', async () => {
    const direct = new ChromiumRuntimeProvider(makeDriver(), { displayName: 'Brave', source: 'built-in' });
    const prepare = jest.fn();
    const provider: BrowserRuntimeProvider = {
      descriptor: { ...direct.descriptor, reference: {
        providerId: 'obscura', origin: 'installed-package', version: '0.2.7', artifactSha256: 'a'.repeat(64),
      } },
      prepare,
    };
    await expect(new BrowserRuntimeCoordinator(provider).prepareDirectLaunch(input))
      .rejects.toMatchObject({ code: 'BINARY_UNVERIFIED' });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('fails closed when a nominally direct provider returns a managed-CDP plan', async () => {
    const direct = new ChromiumRuntimeProvider(makeDriver(), { displayName: 'Brave', source: 'built-in' });
    const provider: BrowserRuntimeProvider = {
      descriptor: direct.descriptor,
      prepare: async () => ({ kind: 'managed-cdp', handle: {} as never }),
    };
    await expect(new BrowserRuntimeCoordinator(provider).prepareDirectLaunch(input))
      .rejects.toMatchObject({ code: 'RUNTIME_UNSUPPORTED' });
  });

  it('pins the provider reference and lease identity in every preparation', async () => {
    const driver = makeDriver();
    const provider = new ChromiumRuntimeProvider(driver, { displayName: 'Brave', source: 'built-in' });
    const prepare = jest.spyOn(provider, 'prepare');
    const runtime = new BrowserRuntimeCoordinator(provider);
    await runtime.prepareDirectLaunch(input);
    await runtime.prepareDirectLaunch({ ...input, leaseToken: 'test-lease-2' });
    expect(prepare).toHaveBeenNthCalledWith(1, expect.objectContaining({
      ownerToken: 'test-lease-1', reference: provider.descriptor.reference,
      profile: expect.objectContaining({
        sessionId, storagePath: input.profilePath, strategyKind: 'chromium-user-data-dir',
      }),
    }));
    expect(prepare).toHaveBeenNthCalledWith(2, expect.objectContaining({ ownerToken: 'test-lease-2' }));
  });
});
