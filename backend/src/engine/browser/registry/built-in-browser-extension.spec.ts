import { BrowserManager } from '../browser.manager';
import { BrowserSelectionService } from '../browser-selection.service';
import { isBrowserType } from '../browser.types';
import { BrowserRuntimeCoordinator } from '../browser-runtime-coordinator';
import { ChromiumRuntimeProvider } from '../providers/chromium-direct/chromium-runtime.provider';
import { Phase4TestBrowser } from '../testing/phase4-test.browser';
import { validateEnv } from '../../../config/env.validation';
import { normalizeLegacyNetwork } from '../../network/effective-network-config';

// Simulate one extra source registration without making the fixture selectable
// in production. The offline build check also compiles a real two-file extension.
jest.mock('./built-in-browser.registry', () => {
  const actual = jest.requireActual('./built-in-browser.registry') as typeof import('./built-in-browser.registry');
  const { Phase4TestBrowser: Driver } = jest.requireActual('../testing/phase4-test.browser') as typeof import('../testing/phase4-test.browser');
  const driver = new Driver();
  return {
    ...actual,
    BUILT_IN_DRIVERS: Object.freeze([...actual.BUILT_IN_DRIVERS, Object.freeze({ driver, displayName: driver.displayName })]),
    BUILT_IN_BROWSER_IDS: Object.freeze([...actual.BUILT_IN_BROWSER_IDS, driver.type]),
  };
});
jest.mock('../browser-driver-plugin', () => ({
  ...jest.requireActual('../browser-driver-plugin'), readInstalledBrowserDrivers: () => [],
}));

const input = {
  sessionId: 'phase4-session', leaseToken: 'phase4-lease', profilePath: '/existing/profile',
  headless: true, configuredArgs: ['--no-sandbox'],
  executable: { executablePath: '/opt/phase4-test-browser', strictExecutablePath: true },
};

describe('Phase 4 source-registered browser extensibility', () => {
  it('uses the same validation, registry, selection, provider and coordinator', async () => {
    const manager = new BrowserManager();
    const type = 'phase4-test-browser';
    expect(isBrowserType(type)).toBe(true);
    expect(() => validateEnv({ BROWSER_TYPE: type })).not.toThrow();
    const selected = new BrowserSelectionService(manager).select({ browser: { type } },
      { profileBasePath: '/existing', executablePath: '/usr/bin/brave' });
    expect(selected.settings.executablePath).toBeUndefined();
    expect(selected.settings.profileBasePath).toBe('/existing');
    expect(selected.driver).toBeInstanceOf(Phase4TestBrowser);
    const provider = selected.registry.resolveProvider(type);
    expect(provider).toBeInstanceOf(ChromiumRuntimeProvider);
    expect(selected.registry.resolveReference(selected.reference).descriptor.displayName).toBe('Phase 4 Test Browser');
    expect(manager.getAllProcessMatchers().some(m => m.type === type)).toBe(true);
    const plan = await new BrowserRuntimeCoordinator(provider).prepareDirectLaunch({ ...input,
      network: normalizeLegacyNetwork({ proxyUrl: 'http://user:secret@proxy:8080' }),
    });
    expect(plan.executablePath).toBe(input.executable.executablePath);
    expect(plan.puppeteer.userDataDir).toBe(input.profilePath);
    expect(plan.puppeteer.args).toContain('--no-first-run');
    expect(plan.puppeteer.args).toContain('--proxy-server=http://proxy:8080');
    expect(plan.puppeteer.args.join(' ')).not.toContain('secret');
  });

  it.each(['--user-data-dir=/wrong', '--al-hakim-lease=wrong', '--proxy-server=http://wrong',
    '--no-sandbox', '--disable-web-security', '--remote-debugging-port=9222', '--', '/tmp/path'])
  ('rejects unreviewed vendor flag %s', async (arg) => {
    const driver = new Phase4TestBrowser();
    jest.spyOn(driver, 'getBrowserSpecificArgs').mockReturnValue([arg]);
    const provider = new ChromiumRuntimeProvider(driver, { displayName: driver.displayName, source: 'built-in' });
    await expect(new BrowserRuntimeCoordinator(provider).prepareDirectLaunch(input))
      .rejects.toMatchObject({ code: 'BROWSER_PREPARATION_FAILED' });
  });
});
