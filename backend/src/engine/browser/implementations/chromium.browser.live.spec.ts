import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ChromiumBrowser } from './chromium.browser';

/**
 * Opt-in real Puppeteer/CDP compatibility test. Requires Chromium installed on
 * the test host and the backend's puppeteer-core dependency. Never uses a real
 * WhatsApp profile or connects to WhatsApp Web.
 *
 * Run with OPENWA_TEST_CHROMIUM_LIVE=1 and the normal backend Jest runner.
 */
const testLive = process.env.OPENWA_TEST_CHROMIUM_LIVE === '1' ? it : it.skip;

describe('ChromiumBrowser — opt-in live Puppeteer compatibility', () => {
  testLive('launches Chromium, negotiates CDP, loads a page, then closes cleanly', async () => {
    const driver = new ChromiumBrowser();
    const executablePath = await driver.resolveExecutablePath({
      executablePath: process.env.BROWSER_EXECUTABLE_PATH,
      strictExecutablePath: Boolean(process.env.BROWSER_EXECUTABLE_PATH),
    });
    const puppeteer = await import('puppeteer-core');
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openwa-chromium-live-'));
    let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
    try {
      browser = await puppeteer.launch({
        executablePath, userDataDir, headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
      });
      const version = await browser.version();
      expect(version).toMatch(/Chrom(?:ium|e)/i);
      const page = await browser.newPage();
      await page.goto('data:text/html,<html><body><p id="ok">chromium-ok</p></body></html>');
      expect(await page.$eval('#ok', (element) => element.textContent)).toBe('chromium-ok');
    } finally {
      try { await browser?.close(); } finally {
        await fs.rm(userDataDir, { recursive: true, force: true });
      }
    }
  }, 60_000);
});
