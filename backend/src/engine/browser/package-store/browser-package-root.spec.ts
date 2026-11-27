import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { resolveBrowserPackageRoot } from './browser-package-root';

describe('single trusted browser package root across app and staging CLI', () => {
  it('preserves original default when not configured', () => {
    assert.equal(resolveBrowserPackageRoot({}, '/srv/backend'), path.resolve('/srv/backend/data/browser-packages/v2'));
  });
  it('accepts only canonical absolute roots', () => {
    const root = path.resolve('/var/lib/openwa/plugin-packages');
    assert.equal(resolveBrowserPackageRoot({ BROWSER_PLUGIN_STORE_ROOT: root }), root);
    for (const bad of ['relative/store', '/tmp/../tmp/plugins', '\0bad'])
      assert.throws(() => resolveBrowserPackageRoot({ BROWSER_PLUGIN_STORE_ROOT: bad }), /BROWSER_PLUGIN_STORE_ROOT_UNSAFE/);
  });
});
