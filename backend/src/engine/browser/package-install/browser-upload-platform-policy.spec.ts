import * as assert from 'node:assert/strict';
import { browserUploadPlatformPolicy } from './browser-upload-platform-policy';

describe('browser upload platform policy', () => {
  it('fails closed on Windows independently of deployment configuration', () => {
    assert.deepEqual(browserUploadPlatformPolicy('win32'), {
      supported: false, blocker: 'UPLOAD_SPOOL_WINDOWS_ACL_NOT_CERTIFIED',
    });
  });
  it('preserves existing non-Windows admission behavior', () => {
    for (const platform of ['linux', 'darwin', 'freebsd'] as const)
      assert.deepEqual(browserUploadPlatformPolicy(platform), { supported: true, blocker: null });
  });
  it('uses the Node runtime platform, not the desktop host', () => {
    assert.deepEqual(browserUploadPlatformPolicy(), browserUploadPlatformPolicy(process.platform));
  });
});
