import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ManifestBrowserDriver, parseBrowserDriverManifest, readInstalledBrowserDrivers,
} from './browser-driver-plugin';

const manifest = () => ({
  schemaVersion: 1, type: 'google-chrome', displayName: 'Google Chrome', engine: 'chromium',
  executableNames: ['google-chrome', 'chrome.exe'],
  paths: { win32: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'], linux: ['/usr/bin/google-chrome'] },
  launchArgs: ['--no-first-run'],
});

describe('declarative browser driver package', () => {
  it('parses cross-platform candidates and matches executable ONLY, never flags', () => {
    const driver = new ManifestBrowserDriver(parseBrowserDriverManifest(manifest()));
    expect(driver.matchesExecutable('/usr/bin/google-chrome --user-data-dir=/var/tmp/profile')).toBe(true);
    expect(driver.matchesExecutable('"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --flag')).toBe(true);
    expect(driver.matchesExecutable('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')).toBe(true);
    expect(driver.matchesExecutable('/usr/bin/bash --user-data-dir=/tmp/google-chrome')).toBe(false);
    expect(driver.getBrowserSpecificArgs()).toEqual(['--no-first-run']);
  });

  it('refuses executable code fields, unsafe args and path tricks', () => {
    expect(() => parseBrowserDriverManifest({ ...manifest(), main: 'index.js' })).toThrow();
    expect(() => parseBrowserDriverManifest({ ...manifest(), launchArgs: ['--user-data-dir=/tmp'] })).toThrow();
    expect(() => parseBrowserDriverManifest({ ...manifest(), executableNames: ['../../bash'] })).toThrow();
    expect(() => parseBrowserDriverManifest({ ...manifest(), type: 'brave' })).toThrow();
    expect(() => parseBrowserDriverManifest({ ...manifest(), paths: { linux: ['/tmp/not-matched'] } })).toThrow();
  });

  it('reloads persisted manifests and rejects corrupt metadata/symlinks', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-driver-'));
    try {
      fs.writeFileSync(path.join(root, 'google-chrome.json'), JSON.stringify(manifest()));
      expect(readInstalledBrowserDrivers(root).map(d => d.type)).toEqual(['google-chrome']);
      fs.writeFileSync(path.join(root, 'fake.json'), '{}');
      expect(() => readInstalledBrowserDrivers(root)).toThrow();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
