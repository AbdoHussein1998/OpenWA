import * as driverStore from './browser-driver-plugin';
import { parseBrowserDriverManifest } from './browser-driver-plugin';
import { BrowserManager } from './browser.manager';
import { BrowserSelectionService } from './browser-selection.service';
import { isBrowserType } from './browser.types';
import { isSessionOwnedBrowserRoot } from './browser-process-identity';
import { BrowserProfileManager } from './browser-profile.manager';

// Fixture tests never touch production browser-driver directories.
jest.mock('./browser-driver-plugin', () => {
  const actual = jest.requireActual('./browser-driver-plugin') as typeof import('./browser-driver-plugin');
  return { ...actual, readInstalledBrowserDrivers: jest.fn(() => []) };
});
const installed = () => driverStore.readInstalledBrowserDrivers as jest.MockedFunction<
  typeof driverStore.readInstalledBrowserDrivers
>;

const custom = () => parseBrowserDriverManifest({
  schemaVersion: 1,
  type: 'sample-browser',
  displayName: 'Sample Browser',
  engine: 'chromium',
  executableNames: ['sample-browser'],
  paths: { linux: ['/opt/sample-browser'] },
});

describe('P2 — shared browser registry snapshot and selection', () => {
  beforeEach(() => installed().mockReturnValue([]));
  afterEach(() => installed().mockReset());

  it('keeps legacy API and the snapshot immutable', () => {
    const manager = new BrowserManager();
    const first = manager.snapshot();
    expect(first.resolve('brave')).toBe(manager.getBrowser('brave'));
    expect(first.resolveProvider('chromium')).toBe(manager.resolveProvider('chromium'));
    expect(first.descriptors).toBe(manager.list());
    expect(first.providerDescriptors).toBe(manager.listProviders());
    expect(first.processMatchers).toBe(manager.getAllProcessMatchers());
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.processMatchers)).toBe(true);
    expect(() => first.resolve('missing')).toThrow(/not registered/);
  });

  it('publishes one new generation and keeps previous readers pinned', () => {
    const manager = new BrowserManager();
    const original = manager.snapshot();
    const mocked = installed().mockReturnValue([custom()]);
    manager.reloadInstalled();
    const changed = manager.snapshot();
    expect(changed.generation).toBe(original.generation + 1);
    expect(manager.has('sample-browser')).toBe(true);
    expect(manager.resolve('sample-browser')).toBe(changed.resolve('sample-browser'));
    expect(manager.listProviders().find(p => p.reference.providerId === 'sample-browser')?.reference.version)
      .toBe('unversioned-v1');
    expect(original.has('sample-browser')).toBe(false);
    expect(original.descriptors).toEqual([
      { type: 'brave', displayName: 'Brave', source: 'built-in' },
      { type: 'chromium', displayName: 'Chromium', source: 'built-in' },
    ]);
    expect(isBrowserType('sample-browser')).toBe(true);
    // A later revision may change executable identity but retain the provider id.
    // Both process matchers must remain available, never deduped by provider id.
    mocked.mockReturnValue([parseBrowserDriverManifest({
      ...custom(), executableNames: ['sample-browser-v2'],
      paths: { linux: ['/opt/sample-browser-v2'] },
    })]);
    manager.reloadInstalled();
    const beforeRemoval = manager.getAllProcessMatchers();
    const sampleMatchers = beforeRemoval.filter(m => m.type === 'sample-browser');
    expect(sampleMatchers).toHaveLength(2);

    mocked.mockReturnValue([]);
    manager.reloadInstalled();
    expect(manager.has('sample-browser')).toBe(false);
    expect(isBrowserType('sample-browser')).toBe(false);
    // A removed driver is no longer selectable, but its previously trusted
    // identity remains available to guard an old live browser profile.
    const profile = '/tmp/known-profile';
    const markers = `--al-hakim-session=account1 --user-data-dir=${profile}`;
    expect(isSessionOwnedBrowserRoot(`/opt/sample-browser ${markers}`,
      'account1', profile, manager.getAllProcessMatchers())).toBe(true);
    const managerForProfiles = new BrowserProfileManager('/tmp/profiles', [], manager);
    const known = (managerForProfiles as unknown as {
      recognizedBrowsers: readonly { type: string }[];
    }).recognizedBrowsers;
    expect(known.filter(entry => entry.type === 'sample-browser')).toHaveLength(2);
    expect(manager.snapshot().generation).toBe(changed.generation + 2);
  });

  it('refuses a corrupt reload without publishing partial state or changing validation', () => {
    const manager = new BrowserManager();
    const existing = manager.snapshot();
    installed().mockImplementation(() => {
      throw new Error('corrupt browser driver manifest');
    });
    expect(() => manager.reloadInstalled()).toThrow(/corrupt browser driver/);
    expect(manager.snapshot()).toBe(existing);
    expect(manager.getAllProcessMatchers()).toBe(existing.processMatchers);
    expect(manager.resolve('brave')).toBe(existing.resolve('brave'));
    expect(isBrowserType('chromium')).toBe(true);
  });

  it('resolves selection from a single registry generation and preserves precedence', () => {
    const manager = new BrowserManager();
    const selector = new BrowserSelectionService(manager);
    const defaults = { profileBasePath: '/var/data/profiles', executablePath: '/usr/bin/brave' };
    const brave = selector.select({}, defaults);
    expect(brave.settings).toEqual({
      type: 'brave', executablePath: '/usr/bin/brave',
      profileBasePath: '/var/data/profiles', strictExecutablePath: false,
    });
    expect(brave.driver).toBe(brave.registry.resolve('brave'));
    expect(brave.registry).toBe(manager.snapshot());
    const chromium = selector.select({
      browser: { type: 'chromium' },
      brave: { executablePath: '/usr/bin/brave', profileBasePath: '/original' },
    }, defaults);
    expect(chromium.settings).toEqual({
      type: 'chromium', executablePath: undefined,
      profileBasePath: '/original', strictExecutablePath: false,
    });
    expect(chromium.driver).toBe(manager.getBrowser('chromium'));
    expect(() => selector.select({ browser: { type: 'not-installed' } }, defaults))
      .toThrow(/not registered/);
  });
});
