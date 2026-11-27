import { boundedBrowserOperation } from './browser-teardown';
import { assertLocalBrowserCdpEndpoint } from './browser-cdp-endpoint-policy';
import type { ManagedBrowserHandle } from './contracts/browser-runtime-handle';
import type {
  BrowserInspectedProcess,
  BrowserOwnedProcessHandle,
  BrowserProcessBirthIdentity,
  BrowserProcessInventory,
  BrowserRuntimeOwnershipVerifier,
  BrowserRuntimeProcessStatus,
} from './contracts/browser-owned-process';

/** No raw process.kill, taskkill, docker stop or remote CDP calls occur here. */
export class BrowserRuntimeOwnershipError extends Error {
  readonly name = 'BrowserRuntimeOwnershipError';
  constructor(readonly code: 'INVALID_HANDLE' | 'PROCESS_IDENTITY_CHANGED' |
    'PROCESS_INVENTORY_UNAVAILABLE' | 'FOREIGN_PROCESS' | 'RUNTIME_STILL_RUNNING' |
    'ACTIVE_GENERATION' | 'WRONG_GENERATION') {
    super(`Browser runtime supervision refused (${code})`);
  }
}

interface TrackedGeneration {
  readonly owner: object;
  readonly handle: ManagedBrowserHandle;
  readonly identity: BrowserOwnedProcessHandle;
  readonly observed: Map<number, BrowserProcessBirthIdentity>;
  stopPromise?: Promise<void>;
  stopCompleted: boolean;
}

/**
 * A P4, opt-in supervisor for trusted, separately managed browser processes.
 * Legacy Puppeteer direct launch continues through BrowserProcessSupervisor
 * and BrowserProfileManager, with unchanged events and teardown behavior.
 *
 * A launcher exiting, a CDP disconnect, or a plugin returning isAlive=false
 * does NOT authorize lease release. A positive OS/container absence check does.
 *
 * This object is deliberately NOT used to launch or terminate OS processes.
 * Its verifier MUST be platform-owned and attest process birth identity.
 */
export class BrowserRuntimeSupervisor {
  private tracked?: TrackedGeneration;

  constructor(private readonly verifier: BrowserRuntimeOwnershipVerifier) {}

  async register(
    owner: object,
    handle: ManagedBrowserHandle,
    identity: BrowserOwnedProcessHandle,
  ): Promise<BrowserRuntimeProcessStatus> {
    if (this.tracked) throw new BrowserRuntimeOwnershipError('ACTIVE_GENERATION');
    this.assertValidHandle(handle, identity);
    assertLocalBrowserCdpEndpoint(handle.connection.browserWSEndpoint);
    await this.verifier.assertCurrentLease(identity.sessionId, identity.ownerToken, identity.profileIdentity);
    await this.verifier.attestTrustedLaunch(identity, handle.connection.browserWSEndpoint);
    const observed = new Map<number, BrowserProcessBirthIdentity>();
    const candidate: TrackedGeneration = {
      owner, handle, identity, observed, stopCompleted: false,
    };
    const status = await this.inspect(candidate);
    if (!status.browserRunning && !status.containerRunning) {
      throw new BrowserRuntimeOwnershipError('INVALID_HANDLE');
    }
    this.tracked = candidate;
    return status;
  }

  async status(owner: object): Promise<BrowserRuntimeProcessStatus> {
    return this.inspect(this.get(owner));
  }

  /**
   * Request graceful termination through a previously trusted runtime handle.
   * A timeout never releases ownership: the operation may still be in flight.
   * Do not treat completion of this method as proof of process death.
   */
  async requestStop(owner: object, reason: string, timeoutMs = 4_000): Promise<void> {
    const current = this.get(owner);
    if (!current.stopCompleted && !current.stopPromise) {
      // Fence before any await: concurrent requests cannot issue duplicate stop.
      const attempt = Promise.resolve().then(async () => {
        await this.inspect(current); // lease + trusted launch + process identities
        await current.handle.stop(reason);
      });
      current.stopPromise = attempt.then(() => {
        current.stopCompleted = true;
      }, (error: unknown) => {
        current.stopPromise = undefined; // explicit retry is permitted
        throw error;
      });
    }
    if (current.stopPromise) {
      await boundedBrowserOperation(() => current.stopPromise!, timeoutMs, 'managed browser graceful stop');
    }
  }

  /**
   * Release the in-memory generation only after independently proving that
   * EVERY observed browser/launcher descendant and the container have exited.
   * An owned process might remain even after Client.destroy or a CDP close.
   */
  async verifyStoppedAndDispose(owner: object): Promise<void> {
    const current = this.get(owner);
    const status = await this.inspect(current);
    if (status.trackedProcessCount || status.containerRunning || await current.handle.isAlive()) {
      throw new BrowserRuntimeOwnershipError('RUNTIME_STILL_RUNNING');
    }
    if (current.stopPromise && !current.stopCompleted) {
      throw new BrowserRuntimeOwnershipError('RUNTIME_STILL_RUNNING');
    }
    // Dispose is cleanup of transport resources, not evidence of process exit.
    await current.handle.dispose();
    const after = await this.inspect(current);
    if (after.trackedProcessCount || after.containerRunning || await current.handle.isAlive()) {
      throw new BrowserRuntimeOwnershipError('RUNTIME_STILL_RUNNING');
    }
    if (this.tracked === current) this.tracked = undefined;
  }

  hasActiveGeneration(): boolean {
    return this.tracked !== undefined;
  }

  private get(owner: object): TrackedGeneration {
    const current = this.tracked;
    if (!current || current.owner !== owner) {
      throw new BrowserRuntimeOwnershipError('WRONG_GENERATION');
    }
    return current;
  }

  private assertValidHandle(handle: ManagedBrowserHandle, identity: BrowserOwnedProcessHandle): void {
    if (
      identity.runtimeKind !== handle.runtimeKind ||
      identity.sessionId !== handle.ownership.sessionId ||
      identity.ownerToken !== handle.ownership.ownerToken ||
      !identity.sessionId || !identity.ownerToken || !identity.profileIdentity ||
      identity.runtimeKind === 'managed-cdp' && !identity.browser ||
      identity.runtimeKind === 'container-cdp' && !identity.container ||
      !identity.browser && !identity.container ||
      (identity.launcher?.pid ?? undefined) !== handle.ownership.launcherPid ||
      (identity.browser?.pid ?? undefined) !== handle.ownership.browserPid ||
      (identity.container?.id ?? undefined) !== handle.ownership.containerId
    ) {
      throw new BrowserRuntimeOwnershipError('INVALID_HANDLE');
    }
    for (const process of [identity.launcher, identity.browser]) {
      if (process && (!Number.isSafeInteger(process.pid) || process.pid < 1 ||
        !process.birthId || !process.commandLine)) {
        throw new BrowserRuntimeOwnershipError('INVALID_HANDLE');
      }
    }
    if (identity.launcher && identity.browser && identity.launcher.pid === identity.browser.pid &&
      (identity.launcher.birthId !== identity.browser.birthId ||
        identity.launcher.commandLine !== identity.browser.commandLine)) {
      throw new BrowserRuntimeOwnershipError('INVALID_HANDLE');
    }
    if (identity.container && (!identity.container.id || !identity.container.birthId)) {
      throw new BrowserRuntimeOwnershipError('INVALID_HANDLE');
    }
  }

  private assertInventory(inventory: BrowserProcessInventory): Map<number, BrowserInspectedProcess> {
    if (!inventory.complete || !Array.isArray(inventory.records)) {
      throw new BrowserRuntimeOwnershipError('PROCESS_INVENTORY_UNAVAILABLE');
    }
    const byPid = new Map<number, BrowserInspectedProcess>();
    for (const record of inventory.records) {
      if (!Number.isSafeInteger(record.pid) || record.pid <= 0 ||
        !Number.isSafeInteger(record.parentPid) || record.parentPid < 0 ||
        typeof record.birthId !== 'string' || !record.birthId ||
        typeof record.commandLine !== 'string' || !record.commandLine ||
        byPid.has(record.pid)) {
        throw new BrowserRuntimeOwnershipError('PROCESS_INVENTORY_UNAVAILABLE');
      }
      byPid.set(record.pid, record);
    }
    return byPid;
  }

  private assertProcessIdentity(
    expected: BrowserProcessBirthIdentity,
    byPid: Map<number, BrowserInspectedProcess>,
  ): boolean {
    const live = byPid.get(expected.pid);
    if (!live) return false;
    if (live.birthId !== expected.birthId || live.commandLine !== expected.commandLine) {
      throw new BrowserRuntimeOwnershipError('PROCESS_IDENTITY_CHANGED');
    }
    return true;
  }

  private assertNoForeignMarkers(process: BrowserInspectedProcess, current: TrackedGeneration): void {
    // Marker-free runtimes rely on attested, platform-owned process births.
    // If a marker is present, it MUST agree with the exact current lease.
    const sessionFlags = process.commandLine.match(/(?:^|\s)--al-hakim-session=(?:"([^"]*)"|(\S+))/g) ?? [];
    const leaseFlags = process.commandLine.match(/(?:^|\s)--al-hakim-lease=(?:"([^"]*)"|(\S+))/g) ?? [];
    if (sessionFlags.some(flag => flag.trim().slice('--al-hakim-session='.length).replace(/^"|"$/g, '') !== current.identity.sessionId) ||
        leaseFlags.some(flag => flag.trim().slice('--al-hakim-lease='.length).replace(/^"|"$/g, '') !== current.identity.ownerToken)) {
      throw new BrowserRuntimeOwnershipError('FOREIGN_PROCESS');
    }
  }

  private trackDescendants(
    current: TrackedGeneration,
    byPid: Map<number, BrowserInspectedProcess>,
  ): void {
    const root = current.identity.browser;
    if (!root || !this.assertProcessIdentity(root, byPid)) return;
    // Only the actual browser's children are tracked. A launcher is never
    // mistaken for the browser merely because it started the process.
    const owned = new Set<number>([root.pid]);
    for (let i = 0; i < byPid.size; i++) {
      let found = false;
      for (const process of byPid.values()) {
        if (!owned.has(process.pid) && owned.has(process.parentPid)) {
          this.assertNoForeignMarkers(process, current);
          const prior = current.observed.get(process.pid);
          if (prior && (prior.birthId !== process.birthId || prior.commandLine !== process.commandLine)) {
            throw new BrowserRuntimeOwnershipError('PROCESS_IDENTITY_CHANGED');
          }
          current.observed.set(process.pid, process);
          owned.add(process.pid);
          found = true;
        }
      }
      if (!found) break;
    }
  }

  private async inspect(current: TrackedGeneration): Promise<BrowserRuntimeProcessStatus> {
    await this.verifier.assertCurrentLease(
      current.identity.sessionId, current.identity.ownerToken, current.identity.profileIdentity,
    );
    await this.verifier.attestTrustedLaunch(current.identity, current.handle.connection.browserWSEndpoint);
    const byPid = this.assertInventory(await this.verifier.inspectProcesses());
    for (const record of [current.identity.launcher, current.identity.browser]) {
      if (record) {
        this.assertProcessIdentity(record, byPid);
        const live = byPid.get(record.pid);
        if (live) this.assertNoForeignMarkers(live, current);
        current.observed.set(record.pid, record);
      }
    }
    for (const record of current.observed.values()) this.assertProcessIdentity(record, byPid);
    this.trackDescendants(current, byPid);
    const browserRunning = !!current.identity.browser &&
      this.assertProcessIdentity(current.identity.browser, byPid);
    const launcherRunning = !!current.identity.launcher &&
      this.assertProcessIdentity(current.identity.launcher, byPid);
    let containerRunning = false;
    if (current.identity.container) {
      if (!this.verifier.inspectContainer) {
        throw new BrowserRuntimeOwnershipError('PROCESS_INVENTORY_UNAVAILABLE');
      }
      const live = await this.verifier.inspectContainer(current.identity.container.id);
      if (live && live.birthId !== current.identity.container.birthId) {
        throw new BrowserRuntimeOwnershipError('PROCESS_IDENTITY_CHANGED');
      }
      containerRunning = !!live;
    }
    return {
      sessionId: current.identity.sessionId,
      browserRunning,
      launcherRunning,
      containerRunning,
      trackedProcessCount: [...current.observed.values()].filter(process => byPid.has(process.pid)).length,
    };
  }
}
