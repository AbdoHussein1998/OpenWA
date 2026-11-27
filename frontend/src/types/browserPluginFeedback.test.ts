import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browserPluginErrorKind } from './browserPluginFeedback.ts';
const err = (status: number, code?: string) => Object.assign(new Error('request failed'), {status, code});
test('structured HTTP errors preserve different upload remedies', () => {
  assert.equal(browserPluginErrorKind(err(503, 'UPLOAD_ADMISSION_FULL')), 'uploadBusy');
  assert.equal(browserPluginErrorKind(err(503, 'UPLOAD_SPOOL_FULL')), 'uploadBusy');
  assert.equal(browserPluginErrorKind(err(503, 'UPLOAD_SPOOL_SPACE_INSUFFICIENT')), 'storageUnavailable');
  assert.equal(browserPluginErrorKind(err(503, 'UPLOAD_SPOOL_WINDOWS_ACL_NOT_CERTIFIED')), 'windowsBlocked');
  assert.equal(browserPluginErrorKind(err(503)), 'serverUnavailable');
  assert.equal(browserPluginErrorKind(err(413)), 'tooLarge');
  assert.equal(browserPluginErrorKind(err(411)), 'lengthRequired');
  assert.equal(browserPluginErrorKind(err(403)), 'permissionDenied');
  assert.equal(browserPluginErrorKind(err(400, 'PUBLISHER_UNTRUSTED')), 'publisherUntrusted');
  assert.equal(browserPluginErrorKind(err(400, 'ARTIFACT_HASH_MISMATCH')), 'integrityFailed');
});
test('abort and uncertain response are not treated as completed job cancellation', () => {
  assert.equal(browserPluginErrorKind(new DOMException('stopped', 'AbortError')), 'uploadStopped');
  assert.equal(browserPluginErrorKind(new Error('UPLOAD_NETWORK_ERROR')), 'uploadUncertain');
  assert.equal(browserPluginErrorKind(new Error('unknown')), undefined);
});
