import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
import { BrowserProfileManager, parseLinuxPidStartTicks } from './browser-profile.manager';

describe('BrowserProfileManager exclusive profile lease', () => {
  let root: string;
  let manager: BrowserProfileManager;

  const lockDir = (id: string) => path.join(root, '.openwa-profile-locks', id);

  const setPidScan = (instance: BrowserProfileManager, pids: number[] = []) => {
    (instance as unknown as { findSessionBrowserPids: jest.Mock }).findSessionBrowserPids =
      jest.fn().mockResolvedValue(pids);
  };

  const addAbandonedLease = async (id: string, overrides: Record<string, unknown> = {}) => {
    const dir = lockDir(id);
    await fs.mkdir(dir, { recursive: true });
    const record = {
      token: randomUUID(),
      pid: 99999999, // not a real process on the test host
      host: os.hostname(),
      acquiredAt: '2026-11-18T12:00:37.541Z',
      ...overrides,
    };
    await fs.writeFile(path.join(dir, 'owner.json'), JSON.stringify(record));
    return record;
  };

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'openwa-profile-lease-'));
    manager = new BrowserProfileManager(root);
    setPidScan(manager);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('never creates or accepts a missing or empty saved profile', async () => {
    await expect(manager.assertSavedProfile('saved')).rejects.toThrow('SAVED_PROFILE_UNAVAILABLE');
    await expect(fs.stat(manager.getProfilePath('saved'))).rejects.toMatchObject({code:'ENOENT'});
    await manager.ensureProfile('saved');
    await expect(manager.assertSavedProfile('saved')).rejects.toThrow('SAVED_PROFILE_UNAVAILABLE');
    await fs.mkdir(path.join(manager.getProfilePath('saved'),'Default'));
    await manager.assertSavedProfile('saved');
  });

  it('binds a legacy profile once under lease and rejects swapped storage, session, or node', async () => {
    const name = 'bound';
    const dbSessionId = randomUUID();
    const profile = manager.getProfilePath(name);
    await manager.ensureProfile(name);
    await fs.mkdir(path.join(profile, 'Default'));
    const release = await manager.acquireProfileLease(name);
    await expect(manager.bindProfileIdentity(name, dbSessionId, 'wrong')).rejects.toThrow();
    expect(await manager.bindProfileIdentity(name, dbSessionId, release.ownerToken)).toBe('verified');
    await release();
    const marker = path.join(profile, '.openwa-profile.json');
    const original = await fs.readFile(marker, 'utf8');
    const read = (id = dbSessionId) => manager.inspectSameNodeProfile(name, {dbSessionId:id});
    expect(await read()).toMatchObject({verdict:'NO_BROWSER_OWNER_DEAD',identity:'verified'});
    expect(await read(randomUUID())).toMatchObject({verdict:'UNKNOWN_UNVERIFIED',identity:'mismatch'});
    await fs.writeFile(marker, JSON.stringify({...JSON.parse(original),nodeId:'other-node'}));
    expect((await read()).identity).toBe('mismatch');
    await fs.writeFile(marker,original);
    await fs.writeFile(path.join(root,'.openwa-storage-id'),randomUUID());
    expect((await read()).identity).toBe('mismatch');
    expect(await fs.readFile(marker,'utf8')).toBe(original);
  }, 30000);

  it('grants one owner, rejects a live competitor and allows reacquire only after release', async () => {
    const release = await manager.acquireProfileLease('one-session');
    const competitor = new BrowserProfileManager(root);
    setPidScan(competitor);
    await expect(competitor.acquireProfileLease('one-session')).rejects.toThrow(/locked by another owner/);
    await expect(manager.assertProfileUnlocked('one-session')).rejects.toThrow(/ownership lock/);
    await release();
    await expect(manager.assertProfileUnlocked('one-session')).resolves.toBeUndefined();
    const releaseAgain = await competitor.acquireProfileLease('one-session');
    await releaseAgain();
  });

  it('never releases the profile lock if a browser PID still exists', async () => {
    const release = await manager.acquireProfileLease('session-1');
    (manager as unknown as { findSessionBrowserPids: jest.Mock }).findSessionBrowserPids.mockResolvedValueOnce([111]);
    await expect(release()).rejects.toThrow(/still live/);
    await expect(manager.acquireProfileLease('session-1')).rejects.toThrow(/locked/);
    await release();
  });

  it('automatically recovers a verified abandoned LOCAL lease without deleting its browser profile', async () => {
    const profile = manager.getProfilePath('abandoned');
    await fs.mkdir(profile);
    await fs.writeFile(path.join(profile, 'keep-auth.txt'), 'preserve this');
    const old = await addAbandonedLease('abandoned');
    const release = await manager.acquireProfileLease('abandoned');
    const current = JSON.parse(await fs.readFile(path.join(lockDir('abandoned'), 'owner.json'), 'utf8'));
    expect(current.token).not.toEqual(old.token);
    expect(current.pid).toEqual(process.pid);
    expect(await fs.readFile(path.join(profile, 'keep-auth.txt'), 'utf8')).toEqual('preserve this');
    await release();
  });

  it('rejects an abandoned lock while any marked Brave process is still alive', async () => {
    await addAbandonedLease('browser-survives');
    setPidScan(manager, [2345]);
    await expect(manager.acquireProfileLease('browser-survives')).rejects.toThrow(/BROWSER_ORPHAN_RECOVERY_UNSAFE/);
    expect(await fs.stat(lockDir('browser-survives'))).toBeDefined();
  });

  it('rejects remote-host locks even when the recorded PID is absent locally', async () => {
    await addAbandonedLease('remote', { host: 'ANOTHER-HOST' });
    await expect(manager.acquireProfileLease('remote')).rejects.toThrow(/locked by another owner/);
  });

  it('rejects a live-PID lock (including a PID that might have been reused)', async () => {
    await addAbandonedLease('live-pid', { pid: process.pid });
    await expect(manager.acquireProfileLease('live-pid')).rejects.toThrow(/locked by another owner/);
  });

  it('rejects missing, malformed or partial owner metadata', async () => {
    await fs.mkdir(lockDir('no-owner'), { recursive: true });
    await expect(manager.acquireProfileLease('no-owner')).rejects.toThrow(/locked by another owner/);
    await addAbandonedLease('bad-owner', { pid: 'not-a-pid' });
    await expect(manager.acquireProfileLease('bad-owner')).rejects.toThrow(/locked by another owner/);
  });

  it('fails closed when process enumeration throws', async () => {
    await addAbandonedLease('enum-failure');
    (manager as unknown as { findSessionBrowserPids: jest.Mock }).findSessionBrowserPids =
      jest.fn().mockRejectedValue(new Error('process inspection unavailable'));
    await expect(manager.acquireProfileLease('enum-failure')).rejects.toThrow(/process inspection unavailable/);
    expect(await fs.stat(lockDir('enum-failure'))).toBeDefined();
  });

  it('does not auto-steal an abandoned recovery claim of uncertain ownership', async () => {
    await addAbandonedLease('recovering');
    await fs.mkdir(path.join(lockDir('recovering'), '.recovery-claim'));
    await expect(manager.acquireProfileLease('recovering')).rejects.toThrow(/locked by another owner/);
  });

  it('only allows one winner when concurrent backends recover the same abandoned lock', async () => {
    await addAbandonedLease('race');
    const second = new BrowserProfileManager(root);
    setPidScan(second);
    const results = await Promise.allSettled([
      manager.acquireProfileLease('race'),
      second.acquireProfileLease('race'),
    ]);
    const winners = results.filter((result) => result.status === 'fulfilled');
    const losers = results.filter((result) => result.status === 'rejected');
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    if (winners[0].status === 'fulfilled') await winners[0].value();
  });

  it('keeps separate locks for different session names', async () => {
    const first = await manager.acquireProfileLease('session-a');
    const second = await manager.acquireProfileLease('session-b');
    await expect(fs.stat(lockDir('session-a'))).resolves.toBeDefined();
    await expect(fs.stat(lockDir('session-b'))).resolves.toBeDefined();
    await first();
    await second();
  });

  it('refuses to kill a merely matching process during normal startup', async () => {
    setPidScan(manager, [4321]);
    const logger = { warn: jest.fn(), log: jest.fn() };
    await expect(manager.assertNoConflictingBrowserProcesses('account1', logger as never)).rejects.toThrow(/does not prove/);
  });

  it('rejects unsafe filesystem keys even when not passed through REST validation', () => {
    expect(() => manager.getProfilePath('../escape')).toThrow(/Unsafe/);
    expect(() => manager.getProfilePath('foo/bar')).toThrow(/Unsafe/);
    expect(() => manager.getProfilePath('valid-name')).not.toThrow();
  });

  it('parses Linux /proc/<pid>/stat start ticks including comm names with spaces and parens', () => {
    const rest = Array.from({ length: 20 }, (_, i) => String(i + 3));
    rest[19] = '987654';
    expect(parseLinuxPidStartTicks(`1 (node (api)) S ${rest.slice(1).join(' ')}`)).toBe('987654');
    expect(parseLinuxPidStartTicks('malformed')).toBeUndefined();
  });

  it('writes incarnation, bootId and pidStartTicks into owner.json when available', async () => {
    const bootId = randomUUID();
    const incarnation = randomUUID();
    (manager as unknown as { readHostBootId: jest.Mock }).readHostBootId = jest.fn().mockResolvedValue(bootId);
    (manager as unknown as { readProcessStartTicks: jest.Mock }).readProcessStartTicks = jest.fn().mockResolvedValue('12345');
    const release = await manager.acquireProfileLease('id-meta', undefined, { incarnation });
    const record = JSON.parse(await fs.readFile(path.join(lockDir('id-meta'), 'owner.json'), 'utf8'));
    expect(record).toMatchObject({ pid: process.pid, host: os.hostname(), incarnation, bootId, pidStartTicks: '12345' });
    await release();
  });

  it('detects PID reuse (same host/bootId/live pid, different start ticks) and OS reboot (different bootId)', async () => {
    const bootA = randomUUID();
    const bootB = randomUUID();
    await addAbandonedLease('pid-reused', { pid: process.pid, bootId: bootA, pidStartTicks: '111' });
    (manager as unknown as { readHostBootId: jest.Mock }).readHostBootId = jest.fn().mockResolvedValue(bootA);
    (manager as unknown as { readProcessStartTicks: jest.Mock }).readProcessStartTicks = jest.fn().mockResolvedValue('222');
    const release1 = await manager.acquireProfileLease('pid-reused');
    await release1();

    await addAbandonedLease('rebooted', { pid: process.pid, bootId: bootA, pidStartTicks: '222' });
    (manager as unknown as { readHostBootId: jest.Mock }).readHostBootId = jest.fn().mockResolvedValue(bootB);
    const release2 = await manager.acquireProfileLease('rebooted');
    await release2();

    // Same bootId and same startTicks stays locked (live owner).
    await addAbandonedLease('still-live', { pid: process.pid, bootId: bootA, pidStartTicks: '222' });
    (manager as unknown as { readHostBootId: jest.Mock }).readHostBootId = jest.fn().mockResolvedValue(bootA);
    await expect(manager.acquireProfileLease('still-live')).rejects.toThrow(/locked by another owner/);
  }, 15000);

  it('classifies same-node profile states fail-closed across all four verdicts', async () => {
    const mockAllProcs = (value: jest.Mock) => {
      (manager as unknown as { assertNoProcessUsesProfile: jest.Mock }).assertNoProcessUsesProfile = value;
    };
    mockAllProcs(jest.fn().mockResolvedValue(undefined));

    // Missing profile dir with no lock and no browsers -> PROFILE_MISSING_OWNER_DEAD
    expect(await manager.inspectSameNodeProfile('missing-dir')).toEqual({
      verdict: 'PROFILE_MISSING_OWNER_DEAD', profilePresent: false, ownerAlive: false, browserRunning: false, browserCount: 0,
    });

    // Present profile dir, dead owner, zero browsers -> NO_BROWSER_OWNER_DEAD
    const profile = manager.getProfilePath('dead-clean');
    await fs.mkdir(profile, { recursive: true });
    await addAbandonedLease('dead-clean');
    expect(await manager.inspectSameNodeProfile('dead-clean')).toEqual({
      verdict: 'NO_BROWSER_OWNER_DEAD', profilePresent: true, ownerAlive: false, browserRunning: false, browserCount: 0,
    });

    // Dead owner, marked orphan browser alive -> ORPHAN_BROWSER_ALIVE
    setPidScan(manager, [4444]);
    expect(await manager.inspectSameNodeProfile('dead-clean')).toEqual({
      verdict: 'ORPHAN_BROWSER_ALIVE', profilePresent: true, ownerAlive: false, browserRunning: true, browserCount: 1,
    });

    // Dead owner, unmarked process using profile -> LIVE_OWNER_OR_BROWSER
    setPidScan(manager, []);
    mockAllProcs(jest.fn().mockRejectedValue(new Error("BROWSER_PROFILE_IN_USE: profile 'dead-clean' is still in use")));
    expect(await manager.inspectSameNodeProfile('dead-clean')).toEqual({
      verdict: 'LIVE_OWNER_OR_BROWSER', profilePresent: true, ownerAlive: false, browserRunning: true, browserCount: 0,
    });

    // Live owner (same incarnation) -> LIVE_OWNER_OR_BROWSER
    mockAllProcs(jest.fn().mockResolvedValue(undefined));
    const inc = randomUUID();
    const liveProfile = manager.getProfilePath('live-owner');
    await fs.mkdir(liveProfile, { recursive: true });
    await addAbandonedLease('live-owner', { pid: process.pid, incarnation: inc });
    expect(await manager.inspectSameNodeProfile('live-owner', { currentIncarnation: inc })).toMatchObject({
      verdict: 'LIVE_OWNER_OR_BROWSER', profilePresent: true, ownerAlive: true,
    });

    // Remote host owner -> UNKNOWN_UNVERIFIED
    await addAbandonedLease('remote-host', { host: 'other-node.invalid' });
    await fs.mkdir(manager.getProfilePath('remote-host'), { recursive: true });
    expect(await manager.inspectSameNodeProfile('remote-host')).toMatchObject({
      verdict: 'UNKNOWN_UNVERIFIED', profilePresent: true,
    });

    // Legacy 12-hex Docker container ID: blocked by default, allowed only with single-node opt-in and zero browsers.
    await addAbandonedLease('legacy-container', { pid: 7, host: '10d7f1ca3092' });
    await fs.mkdir(manager.getProfilePath('legacy-container'), { recursive: true });
    expect(await manager.inspectSameNodeProfile('legacy-container')).toMatchObject({
      verdict: 'UNKNOWN_UNVERIFIED', profilePresent: true,
    });
    expect(
      await manager.inspectSameNodeProfile('legacy-container', { allowLegacySingleNodeContainerHost: true }),
    ).toEqual({
      verdict: 'NO_BROWSER_OWNER_DEAD', profilePresent: true, ownerAlive: false, browserRunning: false, browserCount: 0,
    });

    // Process enumeration error -> UNKNOWN_UNVERIFIED
    mockAllProcs(jest.fn().mockRejectedValue(new Error('EPERM')));
    expect(await manager.inspectSameNodeProfile('dead-clean')).toMatchObject({
      verdict: 'UNKNOWN_UNVERIFIED', profilePresent: true, browserRunning: null,
    });
  });

  it('reclaims a legacy 12-hex container lock only when single-node opt-in is enabled and zero browsers run', async () => {
    const profilePath = manager.getProfilePath('legacy-reclaim');
    await fs.mkdir(profilePath, { recursive: true });
    await fs.writeFile(path.join(profilePath, 'marker.txt'), 'keep-me');
    const oldOwner = await addAbandonedLease('legacy-reclaim', { pid: 7, host: '10d7f1ca3092' });
    (manager as unknown as { inspectAllProcessRecords: jest.Mock }).inspectAllProcessRecords =
      jest.fn().mockResolvedValue([]);

    // Default: stays locked.
    await expect(manager.acquireProfileLease('legacy-reclaim')).rejects.toThrow(/PROFILE_LOCKED/);

    // Opt-in ON + live marked browser PID: refuses without killing or replacing owner.
    setPidScan(manager, [4242]);
    const killSpy = jest.spyOn(process, 'kill');
    await expect(
      manager.acquireProfileLease('legacy-reclaim', undefined, { allowLegacySingleNodeContainerHost: true }),
    ).rejects.toThrow(/BROWSER_ORPHAN_RECOVERY_UNSAFE/);
    expect(killSpy).not.toHaveBeenCalledWith(4242, expect.anything());
    const afterRefusal = JSON.parse(await fs.readFile(path.join(lockDir('legacy-reclaim'), 'owner.json'), 'utf8'));
    expect(afterRefusal.token).toBe(oldOwner.token);
    killSpy.mockRestore();

    // Opt-in ON + unmarked OS process using profilePath: refuses and keeps old owner.
    setPidScan(manager, []);
    (manager as unknown as { inspectAllProcessRecords: jest.Mock }).inspectAllProcessRecords =
      jest.fn().mockResolvedValue([{ pid: 5151, parentPid: 1, commandLine: `/usr/bin/brave --user-data-dir=${profilePath}` }]);
    await expect(
      manager.acquireProfileLease('legacy-reclaim', undefined, { allowLegacySingleNodeContainerHost: true }),
    ).rejects.toThrow(/BROWSER_ORPHAN_RECOVERY_UNSAFE/);

    // Opt-in ON + zero browsers: reclaims only the lock, preserves profile data, writes fresh owner metadata.
    (manager as unknown as { inspectAllProcessRecords: jest.Mock }).inspectAllProcessRecords =
      jest.fn().mockResolvedValue([]);
    const newIncarnation = randomUUID();
    const release = await manager.acquireProfileLease('legacy-reclaim', undefined, {
      incarnation: newIncarnation,
      allowLegacySingleNodeContainerHost: true,
    });
    expect(await fs.readFile(path.join(profilePath, 'marker.txt'), 'utf8')).toBe('keep-me');
    const newOwner = JSON.parse(await fs.readFile(path.join(lockDir('legacy-reclaim'), 'owner.json'), 'utf8'));
    expect(newOwner.token).toBe(release.ownerToken);
    expect(newOwner.token).not.toBe(oldOwner.token);
    expect(newOwner.host).toBe(os.hostname());
    expect(newOwner.incarnation).toBe(newIncarnation);
    await release();

    // Modern locks (with incarnation/bootId/pidStartTicks) or non-12-hex hosts stay locked even with opt-in ON.
    await addAbandonedLease('legacy-with-inc', { pid: 7, host: '10d7f1ca3092', incarnation: randomUUID() });
    await expect(
      manager.acquireProfileLease('legacy-with-inc', undefined, { allowLegacySingleNodeContainerHost: true }),
    ).rejects.toThrow(/PROFILE_LOCKED/);
    await addAbandonedLease('remote-named', { pid: 7, host: 'other-node.invalid' });
    await expect(
      manager.acquireProfileLease('remote-named', undefined, { allowLegacySingleNodeContainerHost: true }),
    ).rejects.toThrow(/PROFILE_LOCKED/);
  });
});
