import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { BrowserIsolatedVolumeAllocator, managedProfileLeasePath } from './browser-isolated-volume-allocator';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';
import type { IsolatedCdpProbeLease } from './browser-managed-cdp-probe-harness';

/** Dedicated V2 profile leases: never share the Brave/Chromium profile-lock namespace. */
export class BrowserInstalledProfileLeaseError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'BrowserInstalledProfileLeaseError'; }
}
const refuse = (code: string): never => { throw new BrowserInstalledProfileLeaseError(code); };
const MAX_LEASE_FILE_BYTES = 2_048;
const HASH = /^[0-9a-f]{64}$/;
const SESSION = /^[A-Za-z0-9-]{1,50}$/;
const VERSION = /^[0-9A-Za-z.-]{1,80}$/;

/** Local-only identity for a future trusted V3 native launch. Not a launch grant. */
export interface NativeV3AttemptBinding {
  readonly manifestSha256: string;
  readonly entrypointSha256: string;
  readonly proxyMode: 'none' | 'host-private-channel-v1';
}
export interface NativeV3Attempt extends NativeV3AttemptBinding {
  readonly attemptId: string;
  readonly reference: InstalledBrowserReference;
  readonly sessionId: string;
  readonly ownerToken: string;
  readonly profileIdentity: string;
  assertCurrent(): Promise<void>;
  /** Single-use in-process dispatch fence. Does not authorize native execution. */
  claimLaunch(): Promise<void>;
  /** Only this exact attempt may clear its journal after trusted stop verification. */
  confirmStopped(stopAndVerify: () => Promise<void>): Promise<void>;
  releaseAfterVerifiedStop(stopAndVerify: () => Promise<void>): Promise<void>;
}

interface LeaseOwner {
  schemaVersion: 1;
  providerId: string;
  version: string;
  artifactSha256: string;
  sessionId: string;
  profileIdentity: string;
  ownerToken: string;
  ownerPid: number;
  ownerHost: string;
  createdAt: string;
}

/**
 * The browser launcher must durably mark its intent BEFORE spawn. On a crash,
 * the launch marker and exclusive lease survive and block a second owner.
 * Recovery is deliberately manual until an audited, birth-attested cross-
 * process recovery flow exists. A PID alone never permits stale-lease takeover.
 */
export interface BrowserInstalledProfileLease extends IsolatedCdpProbeLease {
  readonly profilePath: string;
  readonly leasePath: string;
  markLaunchStarting(): Promise<void>;
  markNativeV3LaunchStarting(binding: NativeV3AttemptBinding): Promise<NativeV3Attempt>;
  /** Retain the session lock across a retry after verified native process exit. */
  confirmAttemptStopped(stopAndVerify: () => Promise<void>): Promise<void>;
  /** Safe only when the backend-owned launcher never recorded an attempt to spawn. */
  releaseIfNoLaunch(): Promise<void>;
  /** Verify the owned process is absent *before* removing the lock. */
  releaseAfterVerifiedStop(stopAndVerify: () => Promise<void>): Promise<void>;
}

export function assertSafeManagedProfilePath(target: string, leaf: 'directory' | 'file' = 'directory'): void {
  const absolute = path.resolve(target);
  let cursor = path.parse(absolute).root;
  const parts = absolute.slice(cursor.length).split(path.sep).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    cursor = path.join(cursor, parts[i]);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(cursor); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    if (stat.isSymbolicLink() || (i !== parts.length - 1 || leaf === 'directory' ? !stat.isDirectory() : !stat.isFile()))
      refuse('V2_PROFILE_PATH_UNSAFE');
  }
}

function syncLeaseDirectory(directory: string): void {
  try {
    const fd = fs.openSync(directory, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch (error) {
    // The existing managed runtime is Linux-only. Windows directory fsync is
    // not an admission guarantee and will need a certified native mechanism.
    if (process.platform !== 'win32') throw error;
  }
}

function durableWriteExclusive(file: string, value: object): void {
  assertSafeManagedProfilePath(path.dirname(file));
  assertSafeManagedProfilePath(file, 'file');
  const bytes = Buffer.from(JSON.stringify(value) + '\n', 'utf8');
  if (bytes.length > MAX_LEASE_FILE_BYTES) refuse('V2_PROFILE_LEASE_METADATA_INVALID');
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  syncLeaseDirectory(path.dirname(file));
}

function readOwner(file: string): LeaseOwner {
  assertSafeManagedProfilePath(file, 'file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 2 || stat.size > MAX_LEASE_FILE_BYTES)
      refuse('V2_PROFILE_LEASE_METADATA_INVALID');
    const raw: unknown = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) refuse('V2_PROFILE_LEASE_METADATA_INVALID');
    const owner = raw as Record<string, unknown>;
    if (Object.keys(owner).sort().join(',') !== [
      'artifactSha256', 'createdAt', 'ownerHost', 'ownerPid', 'ownerToken', 'profileIdentity',
      'providerId', 'schemaVersion', 'sessionId', 'version',
    ].sort().join(',') || owner.schemaVersion !== 1 ||
      typeof owner.providerId !== 'string' || !/^[a-z][a-z0-9-]{2,39}$/.test(owner.providerId) ||
      typeof owner.version !== 'string' || !VERSION.test(owner.version) ||
      typeof owner.artifactSha256 !== 'string' || !HASH.test(owner.artifactSha256) ||
      typeof owner.sessionId !== 'string' || !SESSION.test(owner.sessionId) ||
      typeof owner.profileIdentity !== 'string' || !path.isAbsolute(owner.profileIdentity) ||
      typeof owner.ownerToken !== 'string' || !/^[0-9a-f-]{36}$/.test(owner.ownerToken) ||
      typeof owner.ownerHost !== 'string' || !owner.ownerHost ||
      typeof owner.ownerPid !== 'number' || !Number.isSafeInteger(owner.ownerPid) || owner.ownerPid <= 0 ||
      typeof owner.createdAt !== 'string' || !Number.isFinite(Date.parse(owner.createdAt)))
      refuse('V2_PROFILE_LEASE_METADATA_INVALID');
    return raw as LeaseOwner;
  } catch (error) {
    if (error instanceof BrowserInstalledProfileLeaseError) throw error;
    return refuse('V2_PROFILE_LEASE_METADATA_INVALID');
  } finally { fs.closeSync(fd); }
}

/** A verifier must not clear a different launch record after an async stop. */
function readAttempt(file: string, ownerToken: string): string | undefined {
  assertSafeManagedProfilePath(file, 'file');
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 2 || stat.size > MAX_LEASE_FILE_BYTES)
      return refuse('V2_PROFILE_LAUNCH_MARKER_UNSAFE');
    const raw = fs.readFileSync(fd, 'utf8');
    const value = JSON.parse(raw) as Record<string, unknown> | null;
    const keys = value && typeof value === 'object' ? Object.keys(value).sort().join(',') : '';
    const legacy = keys === 'attemptId,ownerToken,startedAt';
    const native = keys === 'attemptId,entrypointSha256,manifestSha256,ownerToken,proxyMode,schemaVersion,startedAt';
    if (!value || (!legacy && !native) ||
        (native && (value.schemaVersion !== 2 || typeof value.manifestSha256 !== 'string' ||
          !HASH.test(value.manifestSha256) || typeof value.entrypointSha256 !== 'string' ||
          !HASH.test(value.entrypointSha256) || (value.proxyMode !== 'none' && value.proxyMode !== 'host-private-channel-v1'))) ||
        value.ownerToken !== ownerToken || typeof value.attemptId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value.attemptId) ||
        typeof value.startedAt !== 'string' || !Number.isFinite(Date.parse(value.startedAt)))
      return refuse('V2_PROFILE_LAUNCH_MARKER_UNSAFE');
    // Compare the entire marker across an asynchronous stop, not merely its UUID.
    return raw;
  } catch (error) {
    if (error instanceof BrowserInstalledProfileLeaseError) throw error;
    return refuse('V2_PROFILE_LAUNCH_MARKER_UNSAFE');
  } finally { fs.closeSync(fd); }
}

export class BrowserInstalledProfileLeaseManager {
  constructor(private readonly volumes: BrowserIsolatedVolumeAllocator) {}

  /**
   * Exclusive lock acquisition across cooperating local backends. Never reclaim
   * a leftover lock by checking PID alone: the browser might outlive its backend.
   */
  async acquire(sessionId: string, reference: InstalledBrowserReference): Promise<BrowserInstalledProfileLease> {
    if (!SESSION.test(sessionId) || reference.origin !== 'installed-package' ||
        !/^[a-z][a-z0-9-]{2,39}$/.test(reference.providerId) ||
        !VERSION.test(reference.version) || !HASH.test(reference.artifactSha256))
      refuse('V2_PROFILE_LEASE_IDENTITY_INVALID');
    reference = Object.freeze({ ...reference });
    const allocation = this.volumes.allocate(sessionId, reference);
    if (allocation.strategyKind !== 'isolated-volume' || !allocation.storagePath)
      refuse('V2_PROFILE_LEASE_IDENTITY_INVALID');
    const profileIdentity = allocation.storagePath!;
    const fingerprint = path.basename(profileIdentity);
    if (!HASH.test(fingerprint)) refuse('V2_PROFILE_LEASE_IDENTITY_INVALID');
    const leasePath = managedProfileLeasePath(profileIdentity);
    const lockRoot = path.dirname(leasePath);
    assertSafeManagedProfilePath(lockRoot);
    fs.mkdirSync(lockRoot, { recursive: true, mode: 0o700 });
    assertSafeManagedProfilePath(lockRoot);
    // Never touch the stored WhatsApp auth profile during lease acquisition.
    assertSafeManagedProfilePath(profileIdentity);
    try { fs.mkdirSync(leasePath, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        refuse('V2_PROFILE_LEASE_BUSY_OR_RECOVERY_REQUIRED');
      throw error;
    }
    syncLeaseDirectory(lockRoot);
    const ownerToken = randomUUID();
    const owner: LeaseOwner = {
      schemaVersion: 1, providerId: reference.providerId, version: reference.version,
      artifactSha256: reference.artifactSha256, sessionId, profileIdentity,
      ownerToken, ownerPid: process.pid, ownerHost: hostname(), createdAt: new Date().toISOString(),
    };
    // On a failed initial write retain the directory: an uncertain lock is not idle.
    durableWriteExclusive(path.join(leasePath, 'owner.json'), owner);
    let released = false;
    let closing: { mode: 'confirm' | 'release' | 'no-launch'; expectedNative?: string; pending: Promise<void> } | undefined;
    const assertCurrent = async (): Promise<void> => {
      if (released) refuse('V2_PROFILE_LEASE_RELEASED');
      assertSafeManagedProfilePath(profileIdentity);
      assertSafeManagedProfilePath(leasePath);
      const actual = readOwner(path.join(leasePath, 'owner.json'));
      if (actual.ownerToken !== ownerToken || actual.ownerPid !== process.pid ||
          actual.ownerHost !== hostname() || actual.providerId !== reference.providerId ||
          actual.version !== reference.version || actual.artifactSha256 !== reference.artifactSha256 ||
          actual.sessionId !== sessionId || actual.profileIdentity !== profileIdentity)
        refuse('V2_PROFILE_LEASE_OWNER_CHANGED');
    };
    const attemptFile = path.join(leasePath, 'launch.json');
    const finish = (mode: 'confirm' | 'release' | 'no-launch', verify: () => Promise<void>,
      expectedNative?: string): Promise<void> => {
      if (released && mode !== 'confirm' && expectedNative === undefined) return Promise.resolve();
      if (closing) {
        // Never let a different attempt or no-launch cleanup join another stop.
        if (closing.mode === mode && closing.expectedNative === expectedNative) return closing.pending;
        return Promise.reject(new BrowserInstalledProfileLeaseError('V2_PROFILE_LEASE_CLOSE_IN_PROGRESS'));
      }
      const pending = (async () => {
        await assertCurrent();
        if (typeof verify !== 'function') refuse('V2_PROFILE_STOP_VERIFIER_REQUIRED');
        const attempt = readAttempt(attemptFile, ownerToken);
        if (mode === 'no-launch' && attempt !== undefined)
          refuse('V2_PROFILE_LAUNCH_OUTCOME_UNVERIFIED');
        if (expectedNative !== undefined && attempt !== expectedNative)
          refuse('V2_PROFILE_LAUNCH_MARKER_CHANGED');
        if (expectedNative === undefined && attempt !== undefined && JSON.parse(attempt).schemaVersion === 2)
          refuse('V3_PROFILE_ATTEMPT_BOUND_STOP_REQUIRED');
        await verify();
        await assertCurrent();
        if (readAttempt(attemptFile, ownerToken) !== attempt)
          refuse('V2_PROFILE_LAUNCH_MARKER_CHANGED');
        if (mode !== 'confirm') {
          const children = fs.readdirSync(leasePath).sort();
          const expected = attempt === undefined ? ['owner.json'] : ['launch.json', 'owner.json'];
          if (children.length !== expected.length || children.some((name, i) => name !== expected[i]))
            refuse('V2_PROFILE_LEASE_UNEXPECTED_CONTENTS');
        }
        if (attempt !== undefined) {
          fs.unlinkSync(attemptFile);
          syncLeaseDirectory(leasePath);
        }
        if (mode !== 'confirm') {
          fs.unlinkSync(path.join(leasePath, 'owner.json'));
          fs.rmdirSync(leasePath);
          syncLeaseDirectory(lockRoot);
          released = true;
        }
      })();
      closing = { mode, expectedNative, pending };
      const clear = () => { if (closing?.pending === pending) closing = undefined; };
      void pending.then(clear, clear);
      return pending;
    };
    const confirmAttemptStopped = (verify: () => Promise<void>) => finish('confirm', verify);
    const releaseAfterVerifiedStop = (verify: () => Promise<void>) => finish('release', verify);
    const startAttempt = async (binding?: NativeV3AttemptBinding): Promise<NativeV3Attempt | undefined> => {
      // Snapshot before the first await; caller mutations cannot alter the journal.
      const pin = binding && Object.freeze({ manifestSha256: binding.manifestSha256,
        entrypointSha256: binding.entrypointSha256, proxyMode: binding.proxyMode });
      if (pin && (typeof pin.manifestSha256 !== 'string' || typeof pin.entrypointSha256 !== 'string' ||
          !HASH.test(pin.manifestSha256) || !HASH.test(pin.entrypointSha256) ||
          !['none', 'host-private-channel-v1'].includes(pin.proxyMode)))
        refuse('V3_PROFILE_ATTEMPT_BINDING_INVALID');
      await assertCurrent();
      if (closing) refuse('V2_PROFILE_LEASE_CLOSE_IN_PROGRESS');
      const attemptId = randomUUID();
      const record = { ownerToken, attemptId, startedAt: new Date().toISOString(),
        ...(pin ? { schemaVersion: 2, ...pin } : {}) };
      const expected = JSON.stringify(record) + '\n';
      try { durableWriteExclusive(attemptFile, record); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') refuse('V2_PROFILE_PREVIOUS_LAUNCH_UNVERIFIED');
        throw error;
      }
      const assertAttemptCurrent = async () => {
        await assertCurrent();
        if (closing || readAttempt(attemptFile, ownerToken) !== expected)
          refuse('V2_PROFILE_LAUNCH_MARKER_CHANGED');
      };
      await assertAttemptCurrent();
      if (!pin) return undefined;
      let launchClaimed = false;
      const claimLaunch = async () => {
        // No asynchronous boundary between checking and claiming the generation.
        await assertAttemptCurrent();
        if (closing || readAttempt(attemptFile, ownerToken) !== expected)
          refuse('V2_PROFILE_LAUNCH_MARKER_CHANGED');
        if (launchClaimed) refuse('V3_PROFILE_ATTEMPT_ALREADY_DISPATCHED');
        launchClaimed = true;
      };
      return Object.freeze({ ...pin, attemptId, reference, sessionId, ownerToken,
        profileIdentity, assertCurrent: assertAttemptCurrent, claimLaunch,
        confirmStopped: (verify: () => Promise<void>) => finish('confirm', verify, expected),
        releaseAfterVerifiedStop: (verify: () => Promise<void>) => finish('release', verify, expected),
      });
    };
    return Object.freeze({ sessionId, profileIdentity, profilePath: profileIdentity,
      leasePath, ownerToken, assertCurrent,
      markLaunchStarting: async () => { await startAttempt(); },
      markNativeV3LaunchStarting: async (binding: NativeV3AttemptBinding) => {
        if (!binding) return refuse('V3_PROFILE_ATTEMPT_BINDING_INVALID');
        return (await startAttempt(binding))!;
      },
      confirmAttemptStopped,
      releaseIfNoLaunch: () => finish('no-launch', async () => undefined),
      releaseAfterVerifiedStop,
    });
  }
}
