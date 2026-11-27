import { BrowserManager } from './browser.manager';
import { BraveBrowser } from './implementations/brave.browser';
import { ChromiumBrowser } from './implementations/chromium.browser';
import { isBrowserType, SUPPORTED_BROWSER_TYPES } from './browser.types';

describe('BrowserManager (Phases 1–2)', () => {
  it('selects the registered Brave driver without launching a browser', () => {
    const manager = new BrowserManager();
    const driver = manager.getBrowser('brave');
    expect(driver).toBeInstanceOf(BraveBrowser);
    expect(driver.type).toBe('brave');
    expect(manager.getBrowser('brave')).toBe(driver);
    expect(manager.resolve('brave')).toBe(driver);
  });

  it('lists only registered drivers without claiming binary availability', () => {
    const manager = new BrowserManager();
    expect(manager.list()).toEqual([
      { type: 'brave', displayName: 'Brave', source: 'built-in' },
      { type: 'chromium', displayName: 'Chromium', source: 'built-in' },
    ]);
    expect(Object.isFrozen(manager.list())).toBe(true);
    expect(Object.isFrozen(manager.list()[0])).toBe(true);
  });

  it('exposes all registered executable matchers as an immutable snapshot', () => {
    const manager = new BrowserManager();
    const matchers = manager.getAllProcessMatchers();
    expect(matchers).toEqual([manager.getBrowser('brave'), manager.getBrowser('chromium')]);
    expect(manager.resolve('chromium')).toBeInstanceOf(ChromiumBrowser);
    expect(manager.resolve('chromium')).toBe(manager.getBrowser('chromium'));
    expect(Object.isFrozen(matchers)).toBe(true);
    expect(matchers[0].matchesExecutable('/usr/bin/brave --al-hakim-session=a')).toBe(true);
    expect(matchers[0].matchesExecutable('/usr/bin/google-chrome --al-hakim-session=a')).toBe(false);
    expect(matchers[1].matchesExecutable('/usr/bin/chromium --al-hakim-session=a')).toBe(true);
    expect(matchers[1].matchesExecutable('/usr/bin/brave --al-hakim-session=a')).toBe(false);
  });

  it('publishes P1 provider descriptors without changing the existing V1 API', async () => {
    const manager = new BrowserManager();
    const legacyDrivers = manager.list();
    const providers = manager.listProviders();
    expect(legacyDrivers).toEqual([
      { type: 'brave', displayName: 'Brave', source: 'built-in' },
      { type: 'chromium', displayName: 'Chromium', source: 'built-in' },
    ]);
    expect(providers.map(p => p.reference.providerId)).toEqual(['brave', 'chromium']);
    expect(providers.every(p => p.runtimeKind === 'chromium-direct')).toBe(true);
    expect(providers.every(p => p.reference.version === 'built-in')).toBe(true);
    expect(providers.every(p => p.declaredCapabilities.length === 0)).toBe(true);
    expect(Object.isFrozen(providers)).toBe(true);
    expect(Object.isFrozen(providers[0])).toBe(true);
    expect(manager.resolveProvider('brave').descriptor).toBe(providers[0]);
    expect(manager.resolveProvider('chromium').descriptor).toBe(providers[1]);
    expect(() => manager.resolveProvider('unregistered')).toThrow("Browser 'unregistered' is not registered");
    // Resolving the new provider must not change the same V1 driver instance.
    expect(manager.resolve('brave')).toBe(manager.getBrowser('brave'));
  });

  it('rejects unknown browser types at runtime instead of falling back', () => {
    const manager = new BrowserManager();
    expect(isBrowserType('chrome')).toBe(false);
    expect(isBrowserType('chromium')).toBe(true);
    expect(isBrowserType('brave')).toBe(true);
    expect(isBrowserType(null)).toBe(false);
    expect(SUPPORTED_BROWSER_TYPES).toEqual(['brave', 'chromium']);
    expect(() => manager.getBrowser('chrome' as 'brave')).toThrow("Browser 'chrome' is not registered");
  });
});
