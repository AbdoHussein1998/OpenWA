/** Phase 6: declarative, data-only browser driver packages.
 * No uploaded JS, native modules, shell commands or regular expressions are evaluated.
 * A Chromium-family executable is still privileged host software: installation requires ADMIN.
 */
import * as fs from 'fs';
import * as path from 'path';
import { BUILT_IN_BROWSER_IDS } from './registry/built-in-browser.registry';
import type { BrowserInterface, BrowserExecutableOptions } from './interfaces/browser.interface';

export interface BrowserDriverManifest {
  schemaVersion: 1;
  type: string;
  displayName: string;
  engine: 'chromium';
  executableNames: string[];
  paths?: { win32?: string[]; linux?: string[]; darwin?: string[] };
  launchArgs?: string[];
}

const ID = /^[a-z][a-z0-9-]{2,39}$/;
const EXE = /^[a-zA-Z0-9][a-zA-Z0-9._ -]{1,79}$/;
const SAFE_ARGS = new Set(['--no-first-run', '--no-default-browser-check', '--disable-default-apps']);
const ONLY_KEYS = new Set(['schemaVersion', 'type', 'displayName', 'engine', 'executableNames', 'paths', 'launchArgs']);
const PATH_KEYS = new Set(['win32', 'linux', 'darwin']);

export function parseBrowserDriverManifest(input: unknown): BrowserDriverManifest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Browser driver manifest must be a JSON object');
  const raw = input as Record<string, unknown>;
  if (Object.keys(raw).some(key => !ONLY_KEYS.has(key))) throw new Error('Unknown browser driver manifest field');
  if (raw.schemaVersion !== 1 || raw.engine !== 'chromium') throw new Error('Browser plugin requires schemaVersion 1 and engine chromium');
  if (typeof raw.type !== 'string' || !ID.test(raw.type) || BUILT_IN_BROWSER_IDS.includes(raw.type)) throw new Error('Invalid/reserved browser driver id');
  if (typeof raw.displayName !== 'string' || raw.displayName.length > 70 || !/^[a-zA-Z0-9][a-zA-Z0-9 .()_-]{1,69}$/.test(raw.displayName)) {
    throw new Error('Invalid browser display name');
  }
  if (!Array.isArray(raw.executableNames) || raw.executableNames.length < 1 || raw.executableNames.length > 8 ||
      raw.executableNames.some(name => typeof name !== 'string' || !EXE.test(name) || name.trim() !== name || name === '.' || name === '..')) {
    throw new Error('executableNames must contain 1-8 executable basenames');
  }
  if (new Set(raw.executableNames.map(n => String(n).toLowerCase())).size !== raw.executableNames.length) {
    throw new Error('Duplicate executable name');
  }
  const paths: BrowserDriverManifest['paths'] = {};
  if (raw.paths !== undefined) {
    if (!raw.paths || typeof raw.paths !== 'object' || Array.isArray(raw.paths)) throw new Error('Invalid candidate paths');
    for (const [platform, entries] of Object.entries(raw.paths)) {
      if (!PATH_KEYS.has(platform) || !Array.isArray(entries) || entries.length > 12 ||
          entries.some(value => typeof value !== 'string' || value.length > 512 || !(platform === 'win32' ? path.win32.isAbsolute(value) : path.posix.isAbsolute(value)) || /[\r\n\0]/.test(value))) {
        throw new Error('Candidate paths must be absolute host-local paths');
      }
      // Do not let a manifest use arbitrary executables outside its own declared identities.
      for (const value of entries) {
        if (!raw.executableNames.some(name => String(name).toLowerCase() === path.win32.basename(value).toLowerCase() ||
            String(name).toLowerCase() === path.posix.basename(value).toLowerCase())) {
          throw new Error('Candidate path does not match executableNames');
        }
      }
      (paths as Record<string, string[]>)[platform] = [...entries];
    }
  }
  if (raw.launchArgs !== undefined && (!Array.isArray(raw.launchArgs) || raw.launchArgs.length > 3 ||
      raw.launchArgs.some(arg => typeof arg !== 'string' || !SAFE_ARGS.has(arg)))) {
    throw new Error('Browser plugins may only supply allowlisted non-privileged launch flags');
  }
  return Object.freeze({
    schemaVersion: 1, type: raw.type, displayName: raw.displayName, engine: 'chromium',
    executableNames: Object.freeze([...raw.executableNames]) as unknown as string[],
    ...(raw.paths ? { paths: Object.freeze(paths) } : {}),
    ...(raw.launchArgs ? { launchArgs: Object.freeze([...raw.launchArgs]) as unknown as string[] } : {}),
  });
}

/** Store is shared across process restarts, not the existing user-extension directory. */
export function browserDriverDirectory(): string {
  return path.resolve(process.cwd(), 'data', 'browser-drivers');
}

export function readInstalledBrowserDrivers(directory = browserDriverDirectory()): BrowserDriverManifest[] {
  if (!fs.existsSync(directory)) return [];
  if (fs.lstatSync(directory).isSymbolicLink()) throw new Error('Browser driver directory cannot be a symlink');
  const entries = fs.readdirSync(directory).filter(name => name.endsWith('.json')).sort();
  if (entries.length > 32) throw new Error('Too many installed browser drivers');
  return entries.map(name => {
    const filename = path.join(directory, name);
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.size > 8192 || stat.isSymbolicLink()) throw new Error(`Invalid installed driver file: ${name}`);
    const manifest = parseBrowserDriverManifest(JSON.parse(fs.readFileSync(filename, 'utf8')));
    if (name !== `${manifest.type}.json`) throw new Error(`Browser driver filename mismatch: ${name}`);
    return manifest;
  });
}

/** Process matcher recognizes ONLY the command's executable, never flags or profile names. */
export class ManifestBrowserDriver implements BrowserInterface {
  readonly type: string;
  private readonly names: ReadonlySet<string>;

  constructor(private readonly manifest: BrowserDriverManifest) {
    this.type = manifest.type;
    this.names = new Set(manifest.executableNames.map(name => name.toLowerCase()));
  }

  matchesExecutable(commandLine: string): boolean {
    const text = commandLine.trim();
    if (!text || /[\r\n\0]/.test(text)) return false;
    // Paths passed by the API contain no arguments, and may contain spaces on Windows.
    // Process command lines can quote the path or append flags. Never inspect flags
    // for executable identity (flags may contain another driver's name).
    const quoted = text.match(/^"([^"]+)"(?=\s|$)/);
    const head = quoted ? quoted[1] : text.split(/\s+--/)[0].trim();
    const basename = head.replace(/\\/g, '/').split('/').pop()?.toLowerCase() || '';
    if (this.names.has(basename)) return true;
    // Unquoted process strings without a -- delimiter are ambiguous. Fall back
    // only to a single whitespace-separated executable token (no arg matching).
    if (quoted || !/\s/.test(head)) return false;
    const firstToken = head.split(/\s+/)[0];
    return this.names.has(firstToken.replace(/\\/g, '/').split('/').pop()?.toLowerCase() || '');
  }

  getBrowserSpecificArgs(): string[] {
    return [...(this.manifest.launchArgs || [])];
  }

  async resolveExecutablePath(options: BrowserExecutableOptions): Promise<string> {
    const fsAsync = await import('fs/promises');
    const candidates: string[] = [];
    if (options.executablePath?.trim()) candidates.push(options.executablePath.trim());
    if (options.strictExecutablePath && !options.executablePath?.trim()) {
      throw new Error('Explicit browser executable path is empty');
    }
    if (!options.strictExecutablePath) {
      const platformPaths = this.manifest.paths?.[process.platform as 'win32' | 'darwin' | 'linux'] || [];
      candidates.push(...platformPaths);
      const separator = process.platform === 'win32' ? ';' : ':';
      for (const dir of (process.env.PATH || '').split(separator).filter(Boolean)) {
        for (const name of this.manifest.executableNames) candidates.push(path.join(dir, name));
      }
    }
    for (const candidate of candidates) {
      if (!this.matchesExecutable(candidate)) {
        if (options.strictExecutablePath) throw new Error('Browser executable does not match installed driver identity');
        continue;
      }
      try {
        if (!(await fsAsync.stat(candidate)).isFile()) throw new Error('Not a regular file');
        await fsAsync.access(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        if (options.strictExecutablePath) throw new Error('Browser executable is unavailable or not executable');
      }
    }
    throw new Error(`No executable available for browser driver ${this.type}`);
  }
}
