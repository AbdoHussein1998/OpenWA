import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { NativeSupervisorControl } from './native-supervisor-control';
import { verifyNativeFixtureBinary } from './native-supervisor-fixture-launcher';

// Use a private directory under the user's home (not /tmp, whose ancestors are
// intentionally rejected). This verifies the pin without executing any binary.
describe('Trusted fixture binary pin', () => {
  it('rejects relative paths and malformed hashes before reading files', () => {
    assert.throws(() => verifyNativeFixtureBinary({ executablePath: 'fixture', sha256: 'a'.repeat(64) }), /PIN_INVALID/);
    assert.throws(() => verifyNativeFixtureBinary({ executablePath: process.execPath, sha256: 'bad' }), /PIN_INVALID/);
  });
  it('checks exact bytes and rejects hardlinks and mismatched hashes', () => {
    if (process.platform !== 'linux') return; // Windows ACL verification requires native tests.
    const root = fs.mkdtempSync(path.join(require('node:os').userInfo().homedir, 'openwa-pin-test-'));
    try {
      const executablePath = path.join(root, 'fixture');
      fs.writeFileSync(executablePath, 'trusted fixture bytes', { mode: 0o700 });
      const sha256 = createHash('sha256').update('trusted fixture bytes').digest('hex');
      verifyNativeFixtureBinary({ executablePath, sha256 });
      assert.throws(() => verifyNativeFixtureBinary({ executablePath, sha256: 'a'.repeat(64) }), /HASH_MISMATCH/);
      fs.linkSync(executablePath, path.join(root, 'other'));
      assert.throws(() => verifyNativeFixtureBinary({ executablePath, sha256 }), /BINARY_UNSAFE/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

if (process.env.OPENWA_TEST_PROTOCOL_BINARY) {
  describe('Real Go to TypeScript protocol integration (mock scope)', () => {
    it('uses the real Go control server over inherited pipes without spawning a native workload', async () => {
      const child = spawn(process.env.OPENWA_TEST_PROTOCOL_BINARY!, ['-test.run=^TestPrivatePipeProtocolFixture$'], {
        env: { OPENWA_TEST_PROTOCOL_ONLY: '1', ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
        stdio: ['pipe','pipe','pipe'], shell: false,
      });
      const control = new NativeSupervisorControl(child, 3000);
      assert.deepEqual(await control.ready(), { diagnosticPid: 123 });
      assert.deepEqual(await control.status(), { diagnosticPid: 123 });
      assert.deepEqual(await control.status(), { diagnosticPid: 123 });
      await control.stopAndVerify();
    });
  });
}
