import { BrowserManager } from '../browser.manager';
import { matchesBrowserProviderPin, parseBrowserSwitchProviderPin, pinBrowserProvider } from './browser-switch-provider-pin';

describe('P7 switch journal provider version pinning', () => {
  const registry = new BrowserManager();
  it('captures a built-in provider identity, runtime and storage format', () => {
    const snapshot = registry.snapshot();
    const pin = pinBrowserProvider(snapshot.resolveProvider('chromium').descriptor);
    expect(pin.reference).toMatchObject({ providerId: 'chromium', origin: 'built-in', version: 'built-in' });
    expect(matchesBrowserProviderPin(snapshot, 'chromium', pin)).toBe(true);
    expect(matchesBrowserProviderPin(snapshot, 'brave', pin)).toBe(false);
  });
  it('fails closed on mismatched package versions and missing report hash', () => {
    expect(() => parseBrowserSwitchProviderPin({ reference: {
      providerId: 'obscura', version: '0.2.7', origin: 'installed-package', artifactSha256: 'e'.repeat(64),
    }, runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' })).toThrow();
  });
  it('rejects injected, altered or truncated pin values', () => {
    const valid = pinBrowserProvider(registry.snapshot().resolveProvider('brave').descriptor);
    expect(() => parseBrowserSwitchProviderPin({ ...valid, __proto__: null, extra: true })).toThrow();
    expect(() => parseBrowserSwitchProviderPin({ ...valid, reference: {
      ...valid.reference, version: 'fake-version',
    } })).toThrow();
  });
});
