import * as fs from 'fs/promises';
import { constants as fsConstants } from 'fs';
import * as path from 'path';
import type { ChromiumBrowserDriver, BrowserExecutableOptions } from '../interfaces/browser.interface';

/**
 * First-party Chromium (open-source distribution) driver.
 *
 * This driver ONLY resolves the executable and identifies its process. The
 * WhatsApp Web.js lifecycle continues to own Puppeteer, profile paths,
 * ownership flags, process supervision and teardown.
 *
 * A `chrome` binary is accepted only at a known Chromium installation layout;
 * arbitrary google-chrome/chrome.exe fallbacks are deliberately rejected.
 */
export class ChromiumBrowser implements ChromiumBrowserDriver {
  readonly type = 'chromium' as const;
  readonly displayName = 'Chromium';

  /**
   * Check the executable *portion* of a command line; do not match flags,
   * profile paths or incidental mentions of Chromium later in the arguments.
   * This identifies a possible process root, NEVER permission to kill it.
   */
  matchesExecutable(commandLine: string): boolean {
    const executablePart = commandLine.split(/\s--/)[0].trim();
    return /(?:^|[\\/])chromium(?:-browser(?:-stable)?)?(?:\.exe)?(?="|$|\s)/i.test(executablePart) ||
      // The Windows Chromium installer can use chrome.exe in Chromium/Application.
      /(?:^|[\\/])Chromium[\\/]Application[\\/]chrome\.exe(?="|$|\s)/i.test(executablePart) ||
      // Some Linux Chromium packages use an internal `chrome` binary.
      /(?:^|[\\/])chromium(?:-browser)?[\\/]chrome(?="|$|\s)/i.test(executablePart);
  }

  /** All session/profile/lease and sandbox flags remain shared lifecycle-owned. */
  getBrowserSpecificArgs(): string[] {
    return [];
  }

  async resolveExecutablePath(options: BrowserExecutableOptions): Promise<string> {
    const explicitPath = options.executablePath?.trim();

    if (options.strictExecutablePath) {
      if (!explicitPath) {
        throw new Error('Explicit BROWSER_EXECUTABLE_PATH for Chromium must be a non-empty string');
      }
      if (!this.matchesExecutable(explicitPath)) {
        throw new Error(
          `Explicit BROWSER_EXECUTABLE_PATH does not match Chromium driver process identity: ${explicitPath}`,
        );
      }
      if (!(await this.isExecutableFile(explicitPath))) {
        throw new Error(
          `Explicit BROWSER_EXECUTABLE_PATH is missing, inaccessible, or not executable: ${explicitPath}`,
        );
      }
      return explicitPath;
    }

    const candidates: string[] = [];
    const seen = new Set<string>();
    const addCandidate = (candidate?: string | null) => {
      const value = candidate?.trim();
      if (!value || seen.has(value) || !this.matchesExecutable(value)) return;
      seen.add(value);
      candidates.push(value);
    };

    // These are *legacy best-effort* paths, not validated browser-neutral overrides.
    // A configured Brave/Google Chrome path must never silently become Chromium.
    addCandidate(options.executablePath);
    addCandidate(options.puppeteerExecutablePath);

    const pathDirectories = (process.env.PATH ?? '').split(path.delimiter)
      .map((entry) => entry.trim()).filter(Boolean);

    switch (process.platform) {
      case 'win32': {
        const roots = [
          process.env.PROGRAMFILES,
          process.env['PROGRAMFILES(X86)'],
          process.env.LOCALAPPDATA,
          process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Local') : undefined,
        ].filter((entry): entry is string => Boolean(entry));
        for (const root of roots) {
          addCandidate(path.join(root, 'Chromium', 'Application', 'chrome.exe'));
          addCandidate(path.join(root, 'Chromium', 'Application', 'chromium.exe'));
          addCandidate(path.join(root, 'Chromium', 'chromium.exe'));
        }
        for (const directory of pathDirectories) {
          addCandidate(path.join(directory, 'chromium.exe'));
          addCandidate(path.join(directory, 'chromium-browser.exe'));
        }
        break;
      }
      case 'darwin': {
        addCandidate('/Applications/Chromium.app/Contents/MacOS/Chromium');
        if (process.env.HOME) {
          addCandidate(path.join(process.env.HOME, 'Applications', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));
        }
        for (const directory of pathDirectories) {
          addCandidate(path.join(directory, 'chromium'));
          addCandidate(path.join(directory, 'chromium-browser'));
        }
        break;
      }
      case 'linux': {
        for (const candidate of [
          '/usr/bin/chromium', '/usr/bin/chromium-browser',
          '/usr/local/bin/chromium', '/usr/local/bin/chromium-browser',
          '/snap/bin/chromium',
        ]) addCandidate(candidate);
        for (const directory of pathDirectories) {
          addCandidate(path.join(directory, 'chromium'));
          addCandidate(path.join(directory, 'chromium-browser'));
          addCandidate(path.join(directory, 'chromium-browser-stable'));
        }
        break;
      }
      default: {
        for (const directory of pathDirectories) {
          addCandidate(path.join(directory, 'chromium'));
          addCandidate(path.join(directory, 'chromium-browser'));
        }
      }
    }

    for (const candidate of candidates) {
      if (await this.isExecutableFile(candidate)) return candidate;
    }
    throw new Error(
      `Chromium browser executable was not found for platform '${process.platform}'. ` +
      `Checked ${candidates.length} Chromium candidate path(s). ` +
      `Configured paths: ${options.executablePath || '(none)'}, ` +
      `${options.puppeteerExecutablePath || '(none)'}. ` +
      'Install Chromium or set BROWSER_EXECUTABLE_PATH to its executable.',
    );
  }

  private async isExecutableFile(candidate: string): Promise<boolean> {
    try {
      if (!(await fs.stat(candidate)).isFile()) return false;
      await fs.access(candidate, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
}
