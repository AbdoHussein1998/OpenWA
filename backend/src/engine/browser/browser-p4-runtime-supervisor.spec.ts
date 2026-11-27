import { BrowserRuntimeSupervisor } from './browser-runtime-supervisor';
import { assertLocalBrowserCdpEndpoint } from './browser-cdp-endpoint-policy';
import type { ManagedBrowserHandle } from './contracts/browser-runtime-handle';
import type {
  BrowserInspectedProcess,
  BrowserOwnedProcessHandle,
  BrowserRuntimeOwnershipVerifier,
} from './contracts/browser-owned-process';

const token = '00000000-0000-4000-8000-000000000001';
const browser = { pid: 810, birthId: 'boot-A:100', commandLine: '/opt/obscura/obscura --cdp-port=9222' };
const wrapper = { pid: 800, birthId: 'boot-A:90', commandLine: '/opt/obscura/start.sh' };
const descendant = { pid: 811, parentPid: 810, birthId: 'boot-A:101', commandLine: 'obscura --type=renderer' };
const proc = (entry: typeof browser | typeof wrapper, parentPid: number): BrowserInspectedProcess => ({ ...entry, parentPid });

function fixture(kind: 'managed-cdp' | 'container-cdp' = 'managed-cdp') {
  let rows: BrowserInspectedProcess[] = [proc(wrapper, 1), proc(browser, 800), descendant];
  let container: { id: string; birthId: string } | null = { id: 'openwa-ctr-1', birthId: 'container-create-100' };
  let complete = true;
  let leaseIsCurrent = true;
  let trusted = true;
  let alive = true;
  const verify: BrowserRuntimeOwnershipVerifier = {
    assertCurrentLease: jest.fn(async (session: string, owner: string, profile: string) => {
      if (!leaseIsCurrent || session !== 'session-a' || owner !== token || profile !== '/profiles/session-a') {
        throw new Error('Not the active lease');
      }
    }),
    attestTrustedLaunch: jest.fn(async (owned: BrowserOwnedProcessHandle, cdpEndpoint: string) => {
      if (!trusted || owned.sessionId !== 'session-a' || !cdpEndpoint.includes('session-private')) throw new Error('Untrusted launch');
    }),
    inspectProcesses: jest.fn(async () => ({ complete, records: rows })),
    inspectContainer: jest.fn(async () => container),
  };
  const owned: BrowserOwnedProcessHandle = {
    sessionId: 'session-a', ownerToken: token, profileIdentity: '/profiles/session-a',
    runtimeKind: kind,
    launcher: kind === 'managed-cdp' ? wrapper : undefined,
    browser: kind === 'managed-cdp' ? browser : undefined,
    container: kind === 'container-cdp' ? container! : undefined,
  };
  const handle: ManagedBrowserHandle = {
    reference: { providerId: 'obscura', version: '1.0.0', origin: 'installed-package' },
    runtimeKind: kind,
    connection: { mode: 'cdp', browserWSEndpoint: 'ws://127.0.0.1:9222/devtools/browser/session-private' },
    ownership: {
      sessionId: 'session-a', ownerToken: token,
      launcherPid: owned.launcher?.pid, browserPid: owned.browser?.pid,
      containerId: owned.container?.id,
    },
    isAlive: jest.fn(async () => alive),
    stop: jest.fn(async () => { alive = false; }),
    dispose: jest.fn(async () => undefined),
  };
  return {
    verify, owned, handle,
    setProcesses: (next: BrowserInspectedProcess[]) => { rows = next; },
    setComplete: (next: boolean) => { complete = next; },
    setContainer: (next: {id:string;birthId:string} | null) => { container = next; },
    setAlive: (next: boolean) => { alive = next; },
    setLease: (next: boolean) => { leaseIsCurrent = next; },
    setTrusted: (next: boolean) => { trusted = next; },
  };
}

describe('P4 managed/CDP runtime supervision (synthetic, never launches or kills OS processes)', () => {
  it('reserves the generation before asynchronous launch attestation', async () => {
    const ctx = fixture();
    const supervisor = new BrowserRuntimeSupervisor(ctx.verify);
    const owner = {};
    const registration = supervisor.register(owner, ctx.handle, ctx.owned);
    await expect(supervisor.register({}, ctx.handle, ctx.owned)).rejects.toMatchObject({ code: 'ACTIVE_GENERATION' });
    await expect(registration).resolves.toMatchObject({ browserRunning: true });
    await expect(supervisor.status(owner)).resolves.toMatchObject({ trackedProcessCount: 3 });
  });

  it('tracks browser/renderer separately after the wrapper exits; CDP stop is not exit proof', async () => {
    const ctx = fixture();
    const supervisor = new BrowserRuntimeSupervisor(ctx.verify);
    const owner = {};
    const initial = await supervisor.register(owner, ctx.handle, ctx.owned);
    expect(initial.trackedProcessCount).toBe(3);
    ctx.setProcesses([proc(browser, 1), descendant]); // browser reparented after wrapper exits
    expect((await supervisor.status(owner)).browserRunning).toBe(true);
    await supervisor.requestStop(owner, 'shutdown');
    await expect(supervisor.verifyStoppedAndDispose(owner)).rejects.toMatchObject({
      code: 'RUNTIME_STILL_RUNNING',
    });
    expect(ctx.handle.dispose).not.toHaveBeenCalled();
    ctx.setProcesses([]);
    await supervisor.verifyStoppedAndDispose(owner);
    expect(supervisor.hasActiveGeneration()).toBe(false);
  });

  it('rejects a PID reused for an unrelated process', async () => {
    const ctx = fixture();
    const supervisor = new BrowserRuntimeSupervisor(ctx.verify);
    const owner = {};
    await supervisor.register(owner, ctx.handle, ctx.owned);
    ctx.setProcesses([proc(wrapper, 1), { ...proc(browser, 800), birthId: 'boot-A:DIFFERENT' }]);
    await expect(supervisor.requestStop(owner, 'stop')).rejects.toMatchObject({
      code: 'PROCESS_IDENTITY_CHANGED',
    });
    expect(ctx.handle.stop).not.toHaveBeenCalled();
  });

  it('rejects foreign session markers among browser children', async () => {
    const ctx = fixture();
    ctx.setProcesses([proc(wrapper, 1), proc(browser, 800), {
      ...descendant, commandLine: 'obscura --al-hakim-session=session-b',
    }]);
    const supervisor = new BrowserRuntimeSupervisor(ctx.verify);
    await expect(supervisor.register({}, ctx.handle, ctx.owned)).rejects.toMatchObject({
      code: 'FOREIGN_PROCESS',
    });
    expect(ctx.handle.stop).not.toHaveBeenCalled();
  });

  it('requires complete process enumeration and trusted launch provenance', async () => {
    const ctx = fixture();
    const supervisor = new BrowserRuntimeSupervisor(ctx.verify);
    ctx.setComplete(false);
    await expect(supervisor.register({}, ctx.handle, ctx.owned)).rejects.toMatchObject({
      code: 'PROCESS_INVENTORY_UNAVAILABLE',
    });
    ctx.setComplete(true);
    ctx.setTrusted(false);
    await expect(supervisor.register({}, ctx.handle, ctx.owned)).rejects.toThrow('Untrusted launch');
  });

  it('requires the lease at registration, stop, and final verification', async () => {
    const ctx = fixture();
    const supervisor = new BrowserRuntimeSupervisor(ctx.verify);
    const owner = {};
    await supervisor.register(owner, ctx.handle, ctx.owned);
    ctx.setLease(false);
    await expect(supervisor.requestStop(owner, 'stop')).rejects.toThrow('Not the active lease');
    expect(ctx.handle.stop).not.toHaveBeenCalled();
    expect(supervisor.hasActiveGeneration()).toBe(true);
  });

  it('rejects stale owners and prevents replacement while a runtime is active', async () => {
    const ctx = fixture();
    const supervisor = new BrowserRuntimeSupervisor(ctx.verify);
    const owner = {};
    await supervisor.register(owner, ctx.handle, ctx.owned);
    await expect(supervisor.register({}, ctx.handle, ctx.owned)).rejects.toMatchObject({code:'ACTIVE_GENERATION'});
    await expect(supervisor.requestStop({}, 'stop')).rejects.toMatchObject({code:'WRONG_GENERATION'});
    expect(ctx.handle.stop).not.toHaveBeenCalled();
  });

  it('supports independently identified containers and disallows container ID reuse', async () => {
    const ctx = fixture('container-cdp');
    ctx.setProcesses([]);
    const supervisor = new BrowserRuntimeSupervisor(ctx.verify);
    const owner = {};
    expect((await supervisor.register(owner, ctx.handle, ctx.owned)).containerRunning).toBe(true);
    await supervisor.requestStop(owner, 'stop');
    await expect(supervisor.verifyStoppedAndDispose(owner)).rejects.toMatchObject({code:'RUNTIME_STILL_RUNNING'});
    ctx.setContainer({ id: 'openwa-ctr-1', birthId: 'REPLACED' });
    await expect(supervisor.verifyStoppedAndDispose(owner)).rejects.toMatchObject({code:'PROCESS_IDENTITY_CHANGED'});
    ctx.setContainer(null);
    await supervisor.verifyStoppedAndDispose(owner);
  });

  it('retains ownership when the handle claims dead but OS processes remain', async () => {
    const ctx = fixture();
    const supervisor = new BrowserRuntimeSupervisor(ctx.verify);
    const owner = {};
    await supervisor.register(owner, ctx.handle, ctx.owned);
    ctx.setAlive(false);
    await expect(supervisor.verifyStoppedAndDispose(owner)).rejects.toMatchObject({code:'RUNTIME_STILL_RUNNING'});
    expect(ctx.handle.dispose).not.toHaveBeenCalled();
  });

  it('keeps owner fenced when stop times out; late stop cannot dispose automatically', async () => {
    const ctx = fixture();
    let finish!: () => void;
    (ctx.handle.stop as unknown as { mockImplementation: (fn: () => Promise<void>) => void }).mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    const supervisor = new BrowserRuntimeSupervisor(ctx.verify);
    const owner = {};
    await supervisor.register(owner, ctx.handle, ctx.owned);
    await expect(supervisor.requestStop(owner, 'stop', 10)).rejects.toThrow(/timed out/);
    expect(supervisor.hasActiveGeneration()).toBe(true);
    expect(ctx.handle.dispose).not.toHaveBeenCalled();
    finish();
    await Promise.resolve();
    ctx.setProcesses([]);
    ctx.setAlive(false);
    await supervisor.requestStop(owner, 'stop');
    expect(ctx.handle.stop).toHaveBeenCalledTimes(1);
    await supervisor.verifyStoppedAndDispose(owner);
  });

  it('rejects remote, credentialed, hostname-based and spoofed CDP endpoints', () => {
    for (const endpoint of [
      'ws://169.254.169.254:9222/devtools/browser/x',
      'ws://localhost:9222/devtools/browser/x',
      'ws://127.0.0.1.attacker.com:9222/devtools/browser/x',
      'ws://admin:secret@127.0.0.1:9222/x',
      'http://127.0.0.1:9222/x',
      'ws://127.0.0.1:9222/x?token=secret',
      'ws://127.0.0.1:9222/x#fragment',
    ]) {
      expect(() => assertLocalBrowserCdpEndpoint(endpoint)).toThrow();
    }
    expect(() => assertLocalBrowserCdpEndpoint('ws://127.0.0.1:9222/devtools/browser/id')).not.toThrow();
    expect(() => assertLocalBrowserCdpEndpoint('wss://[::1]:9333/devtools/browser/id')).not.toThrow();
  });
});
