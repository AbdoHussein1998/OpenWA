import { BrowserManager } from '../browser.manager';
import { BrowserSelectionService } from '../browser-selection.service';
import { WwebjsBrowserPreparation, resolveWwebjsBrowserConfig } from './wwebjs-browser-preparation';
import type { BrowserV2RuntimeSelector } from './browser-v2-runtime-selector';
import type { BrowserManagedWhatsAppBinding } from './browser-managed-whatsapp-binding';

const settings = { browser: { type: 'chromium', profileBasePath: '/persistent/profiles' },
  puppeteer: { headless: false, args: ['--no-sandbox'], protocolTimeoutMs: 12345 } };

describe('Phase 5 shared browser preparation', () => {
  it('keeps selection, provider, profile manager and strict path pinned across adapter handoff', () => {
    const registry = new BrowserManager();
    const service = new BrowserSelectionService(registry);
    const preparation = new WwebjsBrowserPreparation(registry, service);
    const config = preparation.prepare(settings, { sessionId: 'alice', proxyUrl: 'http://proxy:8080' });
    registry.reloadInstalled();
    const resolved = resolveWwebjsBrowserConfig(config);
    expect(resolved.browserSelection).toBe(config.browserSelection);
    expect(resolved.browserRuntimeProvider).toBe(config.browserRuntimeProvider);
    expect(resolved.browserProfileManager).toBe(config.browserProfileManager);
    expect(resolved.browserDriver).toBe(config.browserDriver);
    expect(resolved.browser?.strictExecutablePath).toBe(false);
    expect(resolved.proxy).toEqual({ url: 'http://proxy:8080', type: 'http' });
  });

  it('creates independent per-session configs and preserves supplied empty proxy values for rejection', () => {
    const preparation = new WwebjsBrowserPreparation(new BrowserManager());
    const a = preparation.prepare(settings, { sessionId: 'alice', proxyUrl: '' });
    const b = preparation.prepare(settings, { sessionId: 'bob', proxyUrl: 'socks5://proxy:1080', proxyType: 'socks5' });
    expect(a.browserProfileManager).not.toBe(b.browserProfileManager);
    expect(a.browserProfileManager.getProfilePath('alice')).not.toBe(b.browserProfileManager.getProfilePath('bob'));
    expect(a.puppeteer?.args).not.toBe(b.puppeteer?.args);
    expect(a.proxy?.url).toBe('');
    expect(b.proxy?.type).toBe('socks5');
  });

  it('never falls back to direct when installed selection fails', () => {
    const selector = { getManagedBinding: () => { throw new Error('SELECTION_BLOCKED'); } } as unknown as BrowserV2RuntimeSelector;
    const preparation = new WwebjsBrowserPreparation(new BrowserManager(), undefined, selector);
    expect(() => preparation.prepare(settings, { sessionId: 'alice' })).toThrow('SELECTION_BLOCKED');
  });

  it('preserves exact managed binding and routes without executing the runtime at construction', () => {
    const reference = { providerId: 'managed', version: '1.0.0', origin: 'installed-package' as const, artifactSha256: 'a'.repeat(64) };
    const open = jest.fn();
    const binding = { reference, descriptor: { reference, runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' }, factory: { open } } as unknown as BrowserManagedWhatsAppBinding;
    const selector = { getManagedBinding: () => binding } as unknown as BrowserV2RuntimeSelector;
    const config = new WwebjsBrowserPreparation(new BrowserManager(), undefined, selector).prepare(settings, { sessionId: 'alice', proxyUrl: 'http://proxy:8080' });
    expect(resolveWwebjsBrowserConfig(config).managedCdp).toBe(binding);
    expect(config.proxy?.url).toBe('http://proxy:8080');
    expect(open).not.toHaveBeenCalled();
  });
});
