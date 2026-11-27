import type { ChromiumBrowserDriver, BrowserExecutableOptions } from '../interfaces/browser.interface';

/** Test-only driver; never included in the production registration list. */
export class Phase4TestBrowser implements ChromiumBrowserDriver {
  readonly type = 'phase4-test-browser';
  readonly displayName = 'Phase 4 Test Browser';

  async resolveExecutablePath(options: BrowserExecutableOptions): Promise<string> {
    const candidate = options.executablePath;
    if (!candidate || !this.matchesExecutable(candidate)) throw new Error('Test executable mismatch');
    return candidate;
  }

  getBrowserSpecificArgs(): string[] { return ['--no-first-run']; }

  matchesExecutable(commandLine: string): boolean {
    const executable = commandLine.split(/\s--/)[0].trim().replace(/^"|"$/g, '');
    return /(?:^|[\\/])phase4-test-browser(?:\.exe)?$/i.test(executable);
  }
}
