import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ChromiumBrowser } from './chromium.browser';

/** Offline tests: no WhatsApp session, Puppeteer instance or real profile is touched. */
describe('ChromiumBrowser (Phase 2)', () => {
  const driver = new ChromiumBrowser();
  let root: string;

  beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'chromium-driver-test-')); });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

  const makeExecutable = async (name: string, root: string) => {
    const pathname = path.join(root, name);
    await fs.writeFile(pathname, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await fs.chmod(pathname, 0o755);
    return pathname;
  };

  it('resolves a strict, executable, Chromium-named explicit path', async () => {
    const candidate = await makeExecutable('chromium', root);
    await expect(driver.resolveExecutablePath({ executablePath: candidate, strictExecutablePath: true }))
      .resolves.toBe(candidate);
  });

  it('accepts a known Windows Chromium installation layout and refuses Google Chrome', () => {
    expect(driver.matchesExecutable('"C:\\Program Files\\Chromium\\Application\\chrome.exe" --foo')).toBe(true);
    expect(driver.matchesExecutable('"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --foo')).toBe(false);
    expect(driver.matchesExecutable('/usr/bin/google-chrome --foo')).toBe(false);
    expect(driver.matchesExecutable('/usr/bin/brave --foo')).toBe(false);
  });

  it('recognizes Linux Chromium names, macOS executable and packaged Linux internal binary', () => {
    expect(driver.matchesExecutable('/usr/bin/chromium --no-sandbox')).toBe(true);
    expect(driver.matchesExecutable('/usr/bin/chromium-browser --no-sandbox')).toBe(true);
    expect(driver.matchesExecutable('/usr/bin/chromium-browser-stable --flag')).toBe(true);
    expect(driver.matchesExecutable('"/Applications/Chromium.app/Contents/MacOS/Chromium" --flag')).toBe(true);
    expect(driver.matchesExecutable('/snap/chromium/current/usr/lib/chromium-browser/chrome --flag')).toBe(true);
  });

  it('does not identify a browser just because its flags/profile mention Chromium', () => {
    expect(driver.matchesExecutable('/usr/bin/brave --user-data-dir=/tmp/chromium')).toBe(false);
    expect(driver.matchesExecutable('/usr/bin/chrome --app=/home/test/chromium')).toBe(false);
    expect(driver.matchesExecutable('/usr/bin/notchromium --flag')).toBe(false);
  });

  it('refuses strict executable paths for a different vendor without fallback', async () => {
    const bravePath = await makeExecutable('brave', root);
    const chromiumPath = await makeExecutable('chromium', root);
    await expect(driver.resolveExecutablePath({
      executablePath: bravePath, puppeteerExecutablePath: chromiumPath,
      strictExecutablePath: true,
    })).rejects.toThrow(/does not match Chromium/);
  });

  it('never uses another vendor from a legacy best-effort path', async () => {
    const bravePath = await makeExecutable('brave', root);
    const chromiumPath = await makeExecutable('chromium', root);
    await expect(driver.resolveExecutablePath({ executablePath: bravePath,
      puppeteerExecutablePath: chromiumPath })).resolves.toBe(chromiumPath);
  });

  it('rejects a missing strict override, directory, or non-executable file', async () => {
    await expect(driver.resolveExecutablePath({ executablePath: '', strictExecutablePath: true }))
      .rejects.toThrow(/non-empty/);
    await expect(driver.resolveExecutablePath({ executablePath: path.join(root, 'chromium'),
      strictExecutablePath: true })).rejects.toThrow(/not executable/);
    await expect(driver.resolveExecutablePath({ executablePath: root,
      strictExecutablePath: true })).rejects.toThrow(/does not match Chromium/);
    const unreadable = path.join(root, 'chromium');
    await fs.writeFile(unreadable, 'not executable', { mode: 0o644 });
    if (process.platform !== 'win32') {
      await expect(driver.resolveExecutablePath({ executablePath: unreadable,
        strictExecutablePath: true })).rejects.toThrow(/not executable/);
    }
  });

  it('never adds profile/session/lease flags as browser-specific args', () => {
    expect(driver.getBrowserSpecificArgs()).toEqual([]);
  });
});
