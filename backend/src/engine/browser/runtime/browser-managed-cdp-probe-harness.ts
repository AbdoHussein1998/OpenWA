import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { BrowserRuntimeSupervisor } from '../browser-runtime-supervisor';
import { assertLocalBrowserCdpEndpoint } from '../browser-cdp-endpoint-policy';
import type {
  BrowserOwnedProcessHandle, BrowserProcessBirthIdentity, BrowserRuntimeOwnershipVerifier,
} from '../contracts/browser-owned-process';
import type { ManagedBrowserHandle } from '../contracts/browser-runtime-handle';
import type { BrowserProviderDescriptor } from '../contracts/browser-provider-descriptor';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';
import { BrowserRuntimeWorkspace } from '../dependencies/browser-runtime-workspace';
import { BrowserRuntimeFactory } from './browser-runtime-factory';
import { BrowserIsolatedVolumeAllocator } from './browser-isolated-volume-allocator';
import { BrowserLinuxProcessInspector, BrowserNativeOwnershipError } from './browser-linux-process-inspector';
import { probeOwnedCdpProtocol, type BrowserCdpProbeReport } from './browser-cdp-protocol-probe';

function refuse(code: string): never { throw new BrowserNativeOwnershipError(code); }
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Trusted backend-authored bootstrap for Chrome-like CDP binaries. Uploaded
 * manifests cannot contribute flags, launch scripts, environment or endpoints.
 * Legacy V2 only. V3 must use a separate native-isolated launcher.
 */
export class ChromiumCdpProbeBootstrap {
  flags(profile: string): string[] {
    return [
      `--user-data-dir=${profile}`, '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0', '--headless=new', '--no-first-run',
      '--no-default-browser-check', '--disable-background-networking',
    ];
  }
  endpointFile(profile: string): string { return path.join(profile, 'DevToolsActivePort'); }
}

export interface IsolatedCdpProbeLease {
  /** Existing profile-manager lease generation, not a plugin-controlled value. */
  readonly ownerToken: string;
  readonly sessionId: string;
  readonly profileIdentity: string;
  assertCurrent(): Promise<void>;
  /** I5d: persist an exclusive launch marker before creating a native process. */
  markLaunchStarting?(): Promise<void>;
}

export interface BrowserIsolatedCdpSession {
  readonly reference: InstalledBrowserReference;
  readonly connection: { readonly browserWSEndpoint: string };
  readonly identity: BrowserOwnedProcessHandle;
  readonly report: BrowserCdpProbeReport;
  /** Point-in-time ownership only, not protected transport attestation. */
  assertCdpOwned(): Promise<void>;
  /** Only live, birth-attested process groups count as owned and running. */
  isAlive(): Promise<boolean>;
  /** Never releases the actual WhatsApp profile lease; caller owns that lease. */
  stopAndVerify(): Promise<void>;
}

function readPrivateCdpEndpoint(filename: string): { endpoint: string; port: number } | null {
  // The browser process itself can write its profile. Never follow a newly
  // installed symlink in any ancestor to read another session's endpoint.
  let ancestor = path.dirname(filename);
  while (true) {
    let info: fs.Stats;
    try { info = fs.lstatSync(ancestor); }
    catch { return refuse('CDP_DISCOVERY_FILE_UNSAFE'); }
    if (!info.isDirectory() || info.isSymbolicLink()) refuse('CDP_DISCOVERY_FILE_UNSAFE');
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  let stat: fs.Stats;
  try { stat = fs.lstatSync(filename); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return refuse('CDP_DISCOVERY_FILE_UNSAFE');
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size < 30 || stat.size > 256)
    refuse('CDP_DISCOVERY_FILE_UNSAFE');
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  let raw: string;
  try {
    const actual = fs.fstatSync(fd);
    if (!actual.isFile() || actual.ino !== stat.ino || actual.size !== stat.size)
      refuse('CDP_DISCOVERY_FILE_CHANGED');
    raw = fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
  const lines = raw.trimEnd().split('\n');
  if (lines.length !== 2 || !/^[1-9]\d{0,4}$/.test(lines[0]) ||
      !/^\/devtools\/browser\/[a-zA-Z0-9-]{16,128}$/.test(lines[1]))
    refuse('CDP_DISCOVERY_RESPONSE_INVALID');
  const port = Number(lines[0]);
  if (port > 65535) refuse('CDP_DISCOVERY_RESPONSE_INVALID');
  const endpoint = `ws://127.0.0.1:${port}${lines[1]}`;
  assertLocalBrowserCdpEndpoint(endpoint);
  return { endpoint, port };
}

/** Shared host-owned Linux launch primitive. Callers must enforce their own
 * verification or production admission policy before invoking it. */
export class BrowserManagedCdpProbeHarness {
  constructor(
    private readonly factory: BrowserRuntimeFactory,
    private readonly workspace: BrowserRuntimeWorkspace,
    private readonly inspector = new BrowserLinuxProcessInspector(),
    private readonly bootstrap = new ChromiumCdpProbeBootstrap(),
  ) {}

  /** Static, non-executing preflight. Actual launch repeats the check. */
  async assertNativeLaunchPermitted(descriptor: BrowserProviderDescriptor, reference: InstalledBrowserReference): Promise<void> {
    this.assertLegacyLaunch(await this.factory.resolveNativeCdpForProbe(descriptor, reference));
  }

  /** Defense in depth: resolving signed bytes is not OS isolation. */
  private assertLegacyLaunch(runtime: Awaited<ReturnType<BrowserRuntimeFactory['resolveNativeCdpForProbe']>>): void {
    if (runtime.receipt?.manifestSchemaVersion === 3 || runtime.launchContract?.kind === 'standard-adapter-v1')
      refuse('V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED');
    if (runtime.receipt?.manifestSchemaVersion !== 2 || runtime.launchContract?.kind !== 'legacy-chromium-v2')
      refuse('RUNTIME_LAUNCH_CONTRACT_UNCERTAIN');
  }

  async launchForIsolatedTest(options: {
    descriptor: BrowserProviderDescriptor;
    reference: InstalledBrowserReference;
    lease: IsolatedCdpProbeLease;
    startupTimeoutMs?: number;
  }): Promise<BrowserIsolatedCdpSession> {
    return this.launchOwned(options);
  }

  /**
   * I5c: same audited ownership/endpoint/stop path as the isolated verifier,
   * but with an existing, provider+major-isolated WhatsApp profile. The caller
   * MUST own a filesystem profile lease whose profile identity is this exact
   * allocation. The lease is NOT released here, including on launch failure.
   *
   * This is a runtime primitive, not a selection/activation endpoint. A signed
   * package and authenticated compatibility report are checked by the caller.
   */
  async launchForOwnedSession(options: {
    descriptor: BrowserProviderDescriptor;
    reference: InstalledBrowserReference;
    lease: IsolatedCdpProbeLease;
    volumes: BrowserIsolatedVolumeAllocator;
    startupTimeoutMs?: number;
  }): Promise<BrowserIsolatedCdpSession> {
    await options.lease.assertCurrent();
    const allocation = options.volumes.allocate(options.lease.sessionId, options.reference);
    if (allocation.strategyKind !== 'isolated-volume' ||
        allocation.storagePath !== options.lease.profileIdentity ||
        !allocation.persistent) refuse('RUNTIME_LEASE_MISMATCH');
    // Persistent credential storage must never be opened without a durable
    // launch marker. Isolated, throwaway compatibility probes remain separate.
    if (typeof options.lease.markLaunchStarting !== 'function')
      refuse('RUNTIME_DURABLE_LAUNCH_MARKER_REQUIRED');
    return this.launchOwned({ ...options, persistentProfilePath: allocation.storagePath });
  }

  private async launchOwned(options: {
    descriptor: BrowserProviderDescriptor;
    reference: InstalledBrowserReference;
    lease: IsolatedCdpProbeLease;
    startupTimeoutMs?: number;
    persistentProfilePath?: string;
  }): Promise<BrowserIsolatedCdpSession> {
    options = { ...options, reference: Object.freeze({ ...options.reference }) };
    if (process.platform !== 'linux') refuse('RUNTIME_OS_INSPECTION_UNSUPPORTED');
    if (!/^[a-zA-Z0-9-]{1,50}$/.test(options.lease.sessionId) ||
        !options.lease.ownerToken || !options.lease.profileIdentity ||
        options.lease.sessionId.length > 50) refuse('RUNTIME_LEASE_INVALID');
    const startupTimeoutMs = options.startupTimeoutMs ?? 12_000;
    if (!Number.isSafeInteger(startupTimeoutMs) || startupTimeoutMs < 500 || startupTimeoutMs > 30_000)
      refuse('RUNTIME_STARTUP_TIMEOUT_INVALID');
    await options.lease.assertCurrent();
    const runtime = await this.factory.resolveNativeCdpForProbe(options.descriptor, options.reference);
    this.assertLegacyLaunch(runtime);
    const scratch = await this.workspace.provision(options.reference, options.lease.sessionId, () => options.lease.assertCurrent());
    let child: ChildProcess | undefined;
    let birth: BrowserProcessBirthIdentity | undefined;
    let supervisor: BrowserRuntimeSupervisor | undefined;
    let owner: object | undefined;
    let attestedEndpoint: string | undefined;
    let spawnError = false;
    let spawnExited = false;
    const profilePath = options.persistentProfilePath ?? path.join(scratch.scratchPath, 'profile');
    try {
    // Never let a browser-reported path redirect its writable user-data-dir.
    // In persistent mode the allocation was computed internally, not by a vendor.
    if (options.persistentProfilePath) {
      // The intended profile (including all ancestors) may not be a symlink.
      // The path is derived by BrowserIsolatedVolumeAllocator, not HTTP input.
      let current = path.resolve(profilePath);
      while (true) {
        try {
          const info = fs.lstatSync(current);
          if (info.isSymbolicLink() || !info.isDirectory()) refuse('RUNTIME_PROFILE_PATH_UNSAFE');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        const parent = path.dirname(current);
        if (current === parent) break;
        current = parent;
      }
      // An existing DevToolsActivePort is ambiguous without the prior browser's
      // proved stop. Do not attach to it or silently delete it.
      if (fs.existsSync(this.bootstrap.endpointFile(profilePath)))
        refuse('RUNTIME_PROFILE_PREVIOUS_CDP_UNRESOLVED');
      fs.mkdirSync(profilePath, { recursive: true, mode: 0o700 });
      let parent = profilePath;
      while (true) {
        const info = fs.lstatSync(parent);
        if (!info.isDirectory() || info.isSymbolicLink()) refuse('RUNTIME_PROFILE_PATH_UNSAFE');
        const next = path.dirname(parent);
        if (next === parent) break;
        parent = next;
      }
    } else {
      fs.mkdirSync(profilePath, { mode: 0o700 });
    }
      await options.lease.assertCurrent();
      // Cross-process profile lock records possible process creation BEFORE spawn.
      // A crash or uncertain process identity leaves this marker for manual recovery.
      await options.lease.markLaunchStarting?.();
      await options.lease.assertCurrent();
      // No shell, caller flags, arbitrary environment or plugin-provided endpoint.
      child = spawn(runtime.executablePath, this.bootstrap.flags(profilePath), {
        shell: false, detached: true, cwd: scratch.scratchPath,
        env: { PATH: '/usr/bin:/bin', HOME: scratch.scratchPath, TMPDIR: scratch.scratchPath,
          LANG: 'C.UTF-8', XDG_CONFIG_HOME: scratch.scratchPath, XDG_CACHE_HOME: scratch.scratchPath },
        stdio: 'ignore', windowsHide: true,
      });
      child.once('error', () => { spawnError = true; });
      child.once('exit', () => { spawnExited = true; });
      if (!child.pid) refuse('BROWSER_LAUNCH_FAILED');
      // A forked process may not have exec'd its native image immediately.
      // Only retry incomplete /proc cmdline reads while THIS child is alive.
      let inspected: ReturnType<BrowserLinuxProcessInspector['inspect']> = null;
      const identityDeadline = Date.now() + 1_500;
      while (!inspected && Date.now() < identityDeadline && !spawnExited && !spawnError) {
        try { inspected = this.inspector.inspect(child.pid); }
        catch (error) {
          if (!(error instanceof BrowserNativeOwnershipError) ||
              error.code !== 'PROCESS_INVENTORY_UNAVAILABLE') throw error;
        }
        if (!inspected) await sleep(15);
      }
      if (!inspected || spawnExited || spawnError) refuse('BROWSER_LAUNCH_FAILED');
      birth = { pid: inspected.pid, birthId: inspected.birthId, commandLine: inspected.commandLine };
      if (!this.inspector.inspectGroup(birth.pid).some(member => member.pid === birth!.pid))
        refuse('PROCESS_GROUP_NOT_ISOLATED');
      if (!this.inspector.inspectSession(birth.pid).some(member => member.pid === birth!.pid))
        refuse('PROCESS_SESSION_NOT_ISOLATED');
      const deadline = Date.now() + startupTimeoutMs;
      const filename = this.bootstrap.endpointFile(profilePath);
      while (Date.now() < deadline) {
        await options.lease.assertCurrent();
        if (spawnError || spawnExited || !this.inspector.assertBirth(birth)) refuse('BROWSER_EXITED_BEFORE_CDP');
        const found = readPrivateCdpEndpoint(filename);
        if (found) {
          this.inspector.assertLoopbackListenerOwned(birth, found.port);
          attestedEndpoint = found.endpoint;
          break;
        }
        await sleep(75);
      }
      if (!attestedEndpoint) refuse('CDP_STARTUP_TIMEOUT');
      // Chromium may update its visible cmdline during bootstrap. Pin the
      // *stable* observed command line after listener attestation; birth ticks
      // were compared on every startup poll to prevent PID-reuse attachment.
      const finalBirth = this.inspector.assertBirth(birth);
      if (!finalBirth) refuse('BROWSER_EXITED_BEFORE_CDP');
      birth = Object.freeze({ pid: finalBirth.pid, birthId: finalBirth.birthId,
        commandLine: finalBirth.commandLine });
      const identity: BrowserOwnedProcessHandle = Object.freeze({
        runtimeKind: 'managed-cdp', sessionId: options.lease.sessionId,
        ownerToken: options.lease.ownerToken, profileIdentity: options.lease.profileIdentity,
        browser: Object.freeze(birth),
      });
      const endpoint = attestedEndpoint;
      const verify: BrowserRuntimeOwnershipVerifier = {
        assertCurrentLease: async (session, ownerToken, profileIdentity) => {
          if (session !== identity.sessionId || ownerToken !== identity.ownerToken ||
              profileIdentity !== identity.profileIdentity) refuse('RUNTIME_LEASE_MISMATCH');
          await options.lease.assertCurrent();
        },
        attestTrustedLaunch: async (owned, observedEndpoint) => {
          // Immutable, in-process attestation of the launch and endpoint (not vendor claims).
          if (owned !== identity || observedEndpoint !== endpoint)
            refuse('CDP_LAUNCH_ATTESTATION_MISMATCH');
        },
        inspectProcesses: async () => this.inspector.inventory(),
      };
      const handle: ManagedBrowserHandle = {
        reference: options.reference, runtimeKind: 'managed-cdp',
        connection: { mode: 'cdp', browserWSEndpoint: endpoint },
        ownership: { sessionId: identity.sessionId, ownerToken: identity.ownerToken, browserPid: birth.pid },
        isAlive: async () => !!this.inspector.assertIdentical(birth!) ||
          this.inspector.inspectSession(birth!.pid).length > 0,
        stop: async () => {
          await options.lease.assertCurrent();
          this.inspector.assertIdentical(birth!);
          // Spawned in a fresh process group. Each member is birth-attested
          // before signaling; escaped/uninspectable children retain the lease.
          const members = this.inspector.inspectGroup(birth!.pid);
          for (const processRecord of members.sort((a, b) => b.pid - a.pid)) {
            if (this.inspector.assertIdentical(processRecord)) {
              try { process.kill(processRecord.pid, 'SIGTERM'); }
              catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
              }
            }
          }
        },
        dispose: async () => undefined,
      };
      supervisor = new BrowserRuntimeSupervisor(verify);
      owner = {};
      await supervisor.register(owner, handle, identity);
      const assertCdpOwned = async () => {
        await options.lease.assertCurrent();
        if (!this.inspector.assertIdentical(birth!)) refuse('BROWSER_EXITED_BEFORE_CDP');
        this.inspector.assertLoopbackListenerOwned(birth!, Number(new URL(endpoint).port));
      };
      const report = await probeOwnedCdpProtocol(endpoint, 8_000, assertCdpOwned);
      // The smoke test is asynchronous: recheck the lease, birth and listener
      // before any caller can attach. These checks do not constitute sandboxing.
      await options.lease.assertCurrent();
      if (!this.inspector.assertIdentical(birth)) refuse('BROWSER_EXITED_BEFORE_CDP');
      this.inspector.assertLoopbackListenerOwned(birth, Number(new URL(endpoint).port));
      let stopPromise: Promise<void> | undefined;
      const doStop = async () => {
        await supervisor!.requestStop(owner!, 'isolated-probe-complete');
        const until = Date.now() + 8_000;
        while (Date.now() < until) {
          const status = await supervisor!.status(owner!);
          if (status.trackedProcessCount === 0 && !status.containerRunning) break;
          await sleep(100);
        }
        if (this.inspector.inspectSession(birth!.pid).length > 0)
          refuse('RUNTIME_ORPHANED_PROCESS_GROUP');
        await supervisor!.verifyStoppedAndDispose(owner!);
        await this.removeKnownChromeSingletonSymlinks(profilePath);
        if (options.persistentProfilePath) this.removeVerifiedCdpPortFile(profilePath);
        await scratch.releaseAfterVerifiedStop(async () => !this.inspector.assertIdentical(birth!) &&
          this.inspector.inspectSession(birth!.pid).length === 0);
      };
      const stopAndVerify = () => {
        if (!stopPromise) stopPromise = doStop().catch(error => { stopPromise = undefined; throw error; });
        return stopPromise;
      };
      return Object.freeze({ reference: options.reference, connection: { browserWSEndpoint: endpoint },
        identity, report, assertCdpOwned, isAlive: handle.isAlive, stopAndVerify });
    } catch (error) {
      // A failure never grants a new lease or ignores an uncertain process.
      // A successfully started child is signalled only if its birth identity is still proven.
      if (child && birth) {
        try {
          // Root may already have exited: its dedicated process group can
          // still contain workers. Signal only birth-attested group members.
          this.inspector.assertBirth(birth);
          for (const member of this.inspector.inspectGroup(birth.pid)) {
            if (this.inspector.assertIdentical(member)) {
              try { process.kill(member.pid, 'SIGTERM'); }
              catch (signalError) {
                if ((signalError as NodeJS.ErrnoException).code !== 'ESRCH') throw signalError;
              }
            }
          }
        } catch { /* leave scratch and lease for manual recovery */ }
      }
      // A spawned child with unknown birth identity is NOT proof of exit.
      // Keep scratch and the external lease for operator reconciliation, even
      // if our first /proc sample failed or the root exited before attestation.
      if (!child || (birth && !this.inspector.assertBirth(birth) &&
          this.inspector.inspectSession(birth.pid).length === 0)) {
        try {
          await this.removeKnownChromeSingletonSymlinks(profilePath);
          await scratch.releaseAfterVerifiedStop(async () => !child ||
            !!birth && !this.inspector.assertIdentical(birth) && this.inspector.inspectSession(birth.pid).length === 0);
        }
        catch { /* never mask the primary failure */ }
      }
      throw error;
    }
  }

  /** Never erase a live or foreign CDP file: only called after verified stop. */
  private removeVerifiedCdpPortFile(profile: string): void {
    const filename = this.bootstrap.endpointFile(profile);
    if (path.dirname(filename) !== profile) refuse('RUNTIME_PROFILE_PATH_UNSAFE');
    try {
      const info = fs.lstatSync(filename);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 256)
        refuse('CDP_DISCOVERY_FILE_UNSAFE');
      fs.unlinkSync(filename);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  /** Chromium sometimes leaves these symlinks even after its process exits.
   * Unlink only exact known names in the private profile; never follow links. */
  private async removeKnownChromeSingletonSymlinks(profile: string): Promise<void> {
    // Parent traversal must never follow a symlink installed by a browser.
    for (const parent of [path.dirname(profile), profile]) {
      const stat = fs.lstatSync(parent);
      if (!stat.isDirectory() || stat.isSymbolicLink())
        refuse('RUNTIME_PROFILE_PATH_UNSAFE');
    }
    for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
      const filename = path.join(profile, name);
      try {
        const stat = fs.lstatSync(filename);
        if (stat.isSymbolicLink()) fs.unlinkSync(filename);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }

}
