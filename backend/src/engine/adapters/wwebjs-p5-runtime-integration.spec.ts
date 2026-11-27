import { Client } from 'whatsapp-web.js';
import { WwebjsLifecycle, type WwebjsLifecycleHost } from './wwebjs-lifecycle';
import type { BrowserProfileManager } from '../browser/browser-profile.manager';
import type { BrowserInterface } from '../browser/interfaces/browser.interface';
import type { BrowserRuntimeProvider } from '../browser/contracts';
import { ChromiumRuntimeProvider } from '../browser/providers/chromium-direct/chromium-runtime.provider';

/** P5 offline integration tests: never launch Puppeteer or touch profiles on disk. */
describe('P5 WhatsApp launch bridge', () => {
  function fixture(provider?: BrowserRuntimeProvider) {
    const calls: string[] = [];
    const release = Object.assign(jest.fn(async () => undefined), { ownerToken: 'lease-one' });
    const profileManager = {
      getProfilePath: jest.fn(() => '/persisted/p5/session'),
      ensureProfile: jest.fn(async () => { calls.push('ensure'); }),
      acquireProfileLease: jest.fn(async () => { calls.push('lease'); return release; }),
      assertNoConflictingBrowserProcesses: jest.fn(async () => { calls.push('process-check'); }),
      removeStaleSingletonFiles: jest.fn(async () => { calls.push('cleanup'); }),
    } as unknown as BrowserProfileManager;
    const browser: BrowserInterface = {
      type: 'brave',
      resolveExecutablePath: jest.fn(async () => { calls.push('resolve'); return '/usr/bin/brave'; }),
      getBrowserSpecificArgs: () => ['--disable-gpu'],
      matchesExecutable: () => true,
    };
    const host = {
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), event: jest.fn() },
      config: {
        sessionId: 'session', sessionDataPath: '/persisted/p5',
        puppeteer: { args: ['--no-sandbox'], headless: true, protocolTimeoutMs: 45_000 },
      },
      getCallbacks: () => ({}), emitState: jest.fn(),
      scheduleAuthReconcile: jest.fn(), clearAuthReconcile: jest.fn(),
      scheduleReadyReconcile: jest.fn(), clearReadyReconcile: jest.fn(),
      startOnboardingWatcher: jest.fn(), clearOnboardingWatcher: jest.fn(),
      clearLiveCalls: jest.fn(), closeInboundMedia: jest.fn(), attachDomainEvents: jest.fn(),
    } as unknown as WwebjsLifecycleHost;
    const lifecycle = new WwebjsLifecycle(host, profileManager, browser, provider);
    const attempt = () => (lifecycle as unknown as {
      runInitAttempt(args: string[], timeout: number, proxy: { username: string; password: string }, pin: null): Promise<void>;
    }).runInitAttempt(['--no-sandbox'], 60_000, { username: 'u', password: 'p' }, null);
    return { lifecycle, host, browser, profileManager, attempt, calls };
  }

  let initialize: jest.SpyInstance;
  beforeEach(() => { initialize = jest.spyOn(Client.prototype, 'initialize').mockResolvedValue(undefined); });
  afterEach(() => { initialize.mockRestore(); });

  it('preserves Client constructor options, profile lease ordering, and proxy credentials', async () => {
    const { lifecycle, attempt, calls } = fixture();
    await attempt();
    expect(lifecycle.client?.options.puppeteer).toEqual({
      headless: true, args: ['--no-sandbox', '--disable-gpu', '--al-hakim-session=session', '--al-hakim-lease=lease-one'],
      userDataDir: '/persisted/p5/session', executablePath: '/usr/bin/brave',
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      protocolTimeout: 45_000,
    });
    expect(lifecycle.client?.options.proxyAuthentication).toEqual({ username: 'u', password: 'p' });
    expect(lifecycle.client?.options.authTimeoutMs).toBe(60_000);
    expect(calls).toEqual(['ensure', 'lease', 'resolve', 'process-check', 'cleanup']);
    expect(initialize).toHaveBeenCalledTimes(1);
  });

  it('rejects managed CDP before profile acquisition or WhatsApp client creation', async () => {
    const driver: BrowserInterface = {
      type: 'brave', resolveExecutablePath: async () => '/usr/bin/brave',
      getBrowserSpecificArgs: () => [], matchesExecutable: () => true,
    };
    const direct = new ChromiumRuntimeProvider(driver, { source: 'built-in', displayName: 'Brave' });
    const provider: BrowserRuntimeProvider = {
      descriptor: { ...direct.descriptor, runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' },
      prepare: jest.fn(),
    };
    const { attempt, profileManager } = fixture(provider);
    await expect(attempt()).rejects.toMatchObject({ code: 'RUNTIME_UNSUPPORTED' });
    expect(profileManager.ensureProfile).not.toHaveBeenCalled();
    expect(initialize).not.toHaveBeenCalled();
  });

  it('rejects a provider with the wrong browser identity at construction', () => {
    const driver: BrowserInterface = {
      type: 'chromium', resolveExecutablePath: async () => '/usr/bin/chromium',
      getBrowserSpecificArgs: () => [], matchesExecutable: () => true,
    };
    const provider = new ChromiumRuntimeProvider(driver, { source: 'built-in', displayName: 'Chromium' });
    expect(() => fixture(provider)).toThrow(/provider does not match/);
  });
});
