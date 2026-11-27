import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { BrowserManager } from '../browser/browser.manager';
import type { BrowserRuntimeProvider } from '../browser/contracts';
import { ChromiumRuntimeProvider } from '../browser/providers/chromium-direct/chromium-runtime.provider';
import type { BrowserInterface } from '../browser/interfaces/browser.interface';

/** Construction-only tests: the WhatsApp Client is never initialized. */
describe('P5 provider pinning at the WhatsApp adapter boundary', () => {
  it('uses the exact runtime provider from its selected registry snapshot', () => {
    const registry = new BrowserManager();
    const selected = registry.snapshot();
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'p5-provider', sessionDataPath: '/sessions',
      browserRegistry: registry,
      browser: { type: 'brave' },
      browserDriver: selected.resolve('brave'),
    });
    const config = (adapter as unknown as { config: {
      browserRuntimeProvider: BrowserRuntimeProvider;
    } }).config;
    expect(config.browserRuntimeProvider).toBe(selected.resolveProvider('brave'));
  });

  it('wraps an explicitly injected custom driver rather than replacing it with the registry driver', () => {
    const registry = new BrowserManager();
    const driver: BrowserInterface = {
      type: 'brave', resolveExecutablePath: async () => '/mock/custom',
      getBrowserSpecificArgs: () => ['--disable-gpu'], matchesExecutable: () => false,
    };
    const adapter = new WhatsAppWebJsAdapter({
      sessionId: 'p5-custom', sessionDataPath: '/sessions',
      browserRegistry: registry, browser: { type: 'brave' }, browserDriver: driver,
    });
    const cfg = (adapter as unknown as { config: {
      browserRuntimeProvider: ChromiumRuntimeProvider;
    } }).config;
    expect(cfg.browserRuntimeProvider).toBeInstanceOf(ChromiumRuntimeProvider);
    expect(cfg.browserRuntimeProvider).not.toBe(registry.snapshot().resolveProvider('brave'));
  });

  it('rejects an injected provider that disagrees with the browser selection', () => {
    const registry = new BrowserManager();
    const other = new ChromiumRuntimeProvider(registry.resolve('chromium'), {
      displayName: 'Chromium', source: 'built-in',
    });
    expect(() => new WhatsAppWebJsAdapter({
      sessionId: 'p5-mismatch', sessionDataPath: '/sessions',
      browserRegistry: registry, browser: { type: 'brave' }, browserRuntimeProvider: other,
    })).toThrow(/runtime provider mismatch/);
  });
});
