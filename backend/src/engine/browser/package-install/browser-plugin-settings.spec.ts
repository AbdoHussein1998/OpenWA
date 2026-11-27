import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserPluginSettings } from './browser-plugin-settings';
import { BrowserPackageInstallJobs } from './browser-install-job.coordinator';
import { FilesystemBrowserPackageStore } from '../package-store/browser-package-store';
import { BrowserPackagePaths } from '../package-store/browser-package-paths';
import { FilesystemBrowserPackageLock } from '../package-store/browser-package-lock';

async function withRoot(fn: (root: string) => Promise<void> | void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-settings-'));
  try { await fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const isCode = (code: string) => (error: unknown) => (error as { code?: string }).code === code;

describe('persistent browser installation policy', () => {
  it('defaults to enabled with no config and persists pause/resume across instances', () => withRoot(async root => {
    const settings = new BrowserPluginSettings(root, {});
    assert.equal(settings.view().installationEnabled, true);
    assert.equal(fs.existsSync(path.join(root, 'plugin-settings.json')), false);
    await settings.setInstallationRequested(false);
    assert.equal(new BrowserPluginSettings(root, {}).view().installationEnabled, false);
    assert.throws(() => settings.assertEnabled(), isCode('PLUGIN_INSTALL_DISABLED'));
    await new BrowserPluginSettings(root, {}).setInstallationRequested(true);
    assert.equal(settings.view().installationEnabled, true);
  }));
  it('deployment deny wins for both old and new flags, malformed flags and cluster', () => withRoot(async root => {
    for (const env of [{ BROWSER_PLUGIN_INSTALL_ENABLED: 'false' }, { BROWSER_PLUGIN_V2_INSTALL_ENABLED: 'false', BROWSER_PLUGIN_INSTALL_ENABLED: 'true' },
      { BROWSER_PLUGIN_INSTALL_ENABLED: 'yes' }, { BROWSER_PACKAGE_CLUSTER_MODE: 'true' }]) {
      const settings = new BrowserPluginSettings(root, env);
      assert.equal(settings.view().deploymentAllowsInstallation, false);
      await assert.rejects(() => settings.setInstallationRequested(true), isCode('PLUGIN_INSTALL_DEPLOYMENT_DISABLED'));
    }
  }));
  it('fails closed on corrupt or unexpected settings instead of restoring defaults', () => withRoot(root => {
    const filename = path.join(root, 'plugin-settings.json');
    for (const data of ['invalid', '{"schemaVersion":1,"installationRequested":true,"activate":true}', '{"schemaVersion":2,"installationRequested":true}', 'x'.repeat(1025)]) {
      fs.writeFileSync(filename, data, { mode: 0o600 });
      assert.throws(() => new BrowserPluginSettings(root, {}).assertEnabled(), isCode('PLUGIN_SETTINGS_INVALID'));
    }
  }));
  it('serializes policy mutations with the existing job intake lock', () => withRoot(async root => {
    const settings = new BrowserPluginSettings(root, {});
    const lock = new FilesystemBrowserPackageLock(new BrowserPackagePaths(root));
    await lock.runExclusive('global-browser-plugin-install-intake-lock', async () => {
      await assert.rejects(() => settings.setInstallationRequested(false), isCode('LOCK_BUSY'));
      assert.equal(settings.view().installationEnabled, true);
    });
    await settings.setInstallationRequested(false);
    assert.equal(settings.view().installationEnabled, false);
  }));
  it('rejects both internal job intake routes while paused, before reading archive or catalog', () => withRoot(async root => {
    await new BrowserPluginSettings(root).setInstallationRequested(false);
    const jobs = new BrowserPackageInstallJobs(new FilesystemBrowserPackageStore({ root }), { root });
    await assert.rejects(() => jobs.enqueueSignedFile('/nonexistent.zip'), isCode('PLUGIN_INSTALL_DISABLED'));
    await assert.rejects(() => jobs.enqueueApprovedCatalog('unknown'), isCode('PLUGIN_INSTALL_DISABLED'));
    assert.equal(jobs.repository.list().length, 0);
  }));
});
