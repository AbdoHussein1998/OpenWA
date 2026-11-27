import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BrowserPackagePaths } from '../package-store/browser-package-paths';
import { FilesystemBrowserPackageLock } from '../package-store/browser-package-lock';
import { BrowserPackageInstallError } from './browser-package-v2.schema';

export interface BrowserPluginInstallationSettings {
  schemaVersion: 1;
  installationRequested: boolean;
  installationEnabled: boolean;
  deploymentAllowsInstallation: boolean;
}
function invalid(): never { throw new BrowserPackageInstallError('PLUGIN_SETTINGS_INVALID'); }

/** Only inert package admission is configurable here. No execution/security gates. */
export class BrowserPluginSettings {
  private readonly paths: BrowserPackagePaths;
  private readonly filename: string;
  constructor(root: string, private readonly env: NodeJS.ProcessEnv = process.env) {
    this.paths = new BrowserPackagePaths(root);
    this.filename = path.join(this.paths.root, 'plugin-settings.json');
  }
  private assertRoot(): void {
    this.paths.assertNoSymlink(this.paths.root);
    try {
      const st = fs.lstatSync(this.paths.root);
      if (!st.isDirectory() || (process.platform !== 'win32' &&
        ((st.mode & 0o022) !== 0 || st.uid !== process.getuid?.()))) invalid();
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  private read(): boolean {
    this.assertRoot();
    this.paths.assertNoSymlink(this.filename);
    let fd: number;
    try {
      const st = fs.lstatSync(this.filename);
      if (!st.isFile() || st.nlink !== 1) invalid();
      fd = fs.openSync(this.filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true; throw error; }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.size > 1024 || (process.platform !== 'win32' &&
        ((st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()))) invalid();
      const buffer = Buffer.alloc(1025);
      const n = fs.readSync(fd, buffer, 0, buffer.length, 0);
      if (n !== st.size || n > 1024) invalid();
      const value = JSON.parse(buffer.subarray(0, n).toString('utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2 ||
        value.schemaVersion !== 1 || typeof value.installationRequested !== 'boolean') invalid();
      return value.installationRequested;
    } catch { return invalid(); } finally { fs.closeSync(fd); }
  }
  view(): BrowserPluginInstallationSettings {
    // Both flags are deny-wins; old deployment configs continue to work.
    const allowed = [this.env.BROWSER_PLUGIN_INSTALL_ENABLED, this.env.BROWSER_PLUGIN_V2_INSTALL_ENABLED]
      .every(flag => flag === undefined || flag === 'true') && this.env.BROWSER_PACKAGE_CLUSTER_MODE !== 'true';
    const requested = this.read();
    return { schemaVersion: 1, installationRequested: requested, installationEnabled: allowed && requested,
      deploymentAllowsInstallation: allowed };
  }
  assertEnabled(): void {
    if (!this.view().installationEnabled) throw new BrowserPackageInstallError('PLUGIN_INSTALL_DISABLED');
  }
  async setInstallationRequested(enabled: boolean): Promise<BrowserPluginInstallationSettings> {
    if (typeof enabled !== 'boolean') invalid();
    // Same lock as final job admission: no new job can be published behind a completed pause.
    return new FilesystemBrowserPackageLock(this.paths).runExclusive('global-browser-plugin-install-intake-lock', async () => {
      const current = this.view();
      if (enabled && !current.deploymentAllowsInstallation)
        throw new BrowserPackageInstallError('PLUGIN_INSTALL_DEPLOYMENT_DISABLED');
      if (current.installationRequested === enabled) return current;
      this.paths.ensurePrivateDirectory(this.paths.root);
      this.assertRoot();
      const temporary = path.join(this.paths.root, `.plugin-settings-${randomUUID()}.tmp`);
      try {
        const fd = fs.openSync(temporary, 'wx', 0o600);
        try { fs.writeFileSync(fd, JSON.stringify({ schemaVersion: 1, installationRequested: enabled })); fs.fsyncSync(fd); }
        finally { fs.closeSync(fd); }
        this.paths.assertNoSymlink(this.filename);
        fs.renameSync(temporary, this.filename);
        if (process.platform !== 'win32') {
          const dir = fs.openSync(this.paths.root, 'r');
          try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
        }
      } finally { try { fs.unlinkSync(temporary); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; } }
      return this.view();
    });
  }
}
