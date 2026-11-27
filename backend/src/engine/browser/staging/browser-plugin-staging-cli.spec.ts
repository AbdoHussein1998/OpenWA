import * as assert from 'node:assert/strict';
import { runBrowserPluginStagingCheck } from './browser-plugin-staging-cli';

describe('staging CLI cannot turn on production runtime capabilities', () => {
  it('refuses an ordinary environment before opening a native browser', async () => {
    await assert.rejects(runBrowserPluginStagingCheck('example-browser', '1.0.0', {}),
      /STAGING_PRIVATE_LINUX_HOST_REQUIRED/);
  });
  it('refuses production mode or an enabled production switch', async () => {
    for (const environment of [
      { BROWSER_V3_STAGING_ONLY: 'true', NODE_ENV: 'production' },
      { BROWSER_V3_STAGING_ONLY: 'true', BROWSER_V2_ACTIVATION_ENABLED: 'true' },
    ]) {
      await assert.rejects(runBrowserPluginStagingCheck('example-browser', '1.0.0', environment),
        /STAGING_PRIVATE_LINUX_HOST_REQUIRED/);
    }
  });
});
