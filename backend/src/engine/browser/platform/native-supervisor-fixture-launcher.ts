import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { NativeSupervisorControl } from './native-supervisor-control';

/** Operator-owned development binary pin. Not a package manifest or HTTP DTO.
 * The directory and its ancestors must be provisioned against replacement by
 * untrusted principals. Hashing is not a substitute for filesystem ACLs. */
export interface NativeFixtureBinaryPin {
  readonly executablePath: string;
  readonly sha256: string;
}
export function verifyNativeFixtureBinary(pin: NativeFixtureBinaryPin): void {
  if (!path.isAbsolute(pin.executablePath) || path.resolve(pin.executablePath) !== pin.executablePath ||
      !/^[a-f0-9]{64}$/.test(pin.sha256) || !['linux', 'win32'].includes(process.platform) ||
      !['x64', 'arm64'].includes(process.arch)) throw new Error('NATIVE_FIXTURE_PIN_INVALID');
  try {
    let cursor = pin.executablePath;
    while (true) {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink() || (cursor === pin.executablePath ? !stat.isFile() : !stat.isDirectory()))
        throw new Error('NATIVE_FIXTURE_BINARY_UNSAFE');
      // Windows ACLs require independent verification; POSIX modes are not ACLs.
      if (process.platform === 'linux' && ((stat.mode & 0o022) !== 0 ||
          (stat.uid !== 0 && stat.uid !== process.geteuid?.()))) throw new Error('NATIVE_FIXTURE_BINARY_UNSAFE');
      const parent = path.dirname(cursor); if (parent === cursor) break; cursor = parent;
    }
    const fd = fs.openSync(pin.executablePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const before = fs.fstatSync(fd);
      if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > 64 * 1024 * 1024)
        throw new Error('NATIVE_FIXTURE_BINARY_UNSAFE');
      const hash = createHash('sha256'), buffer = Buffer.alloc(128 * 1024);
      let offset = 0;
      while (offset < before.size) {
        const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, before.size - offset), offset);
        if (!n) throw new Error('NATIVE_FIXTURE_BINARY_CHANGED');
        hash.update(buffer.subarray(0, n)); offset += n;
      }
      const after = fs.fstatSync(fd), current = fs.lstatSync(pin.executablePath);
      for (const observed of [after, current]) {
        if (observed.dev !== before.dev || observed.ino !== before.ino || observed.size !== before.size ||
            observed.mtimeMs !== before.mtimeMs || observed.ctimeMs !== before.ctimeMs)
          throw new Error('NATIVE_FIXTURE_BINARY_CHANGED');
      }
      if (hash.digest('hex') !== pin.sha256) throw new Error('NATIVE_FIXTURE_HASH_MISMATCH');
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if (error instanceof Error && /^NATIVE_FIXTURE_/.test(error.message)) throw error;
    throw new Error('NATIVE_FIXTURE_BINARY_UNAVAILABLE');
  }
}

/** Fixed command only. No browser path/arguments, secrets or caller-provided
 * environment can enter this development launcher. No production callers. */
export function launchPinnedNativeFixture(pin: NativeFixtureBinaryPin): NativeSupervisorControl {
  const fixed = Object.freeze({ ...pin });
  verifyNativeFixtureBinary(fixed);
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['SystemRoot', 'OPENWA_TEST_CGROUP_PARENT', 'OPENWA_TEST_CHILD_UID',
    'OPENWA_TEST_CHILD_GID', 'OPENWA_TEST_RECOVERY_ROOT']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const child = spawn(fixed.executablePath, ['serve-fixture'], { shell: false, cwd: path.dirname(fixed.executablePath),
    env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  return new NativeSupervisorControl(child);
}
