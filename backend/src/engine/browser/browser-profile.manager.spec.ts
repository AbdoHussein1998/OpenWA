import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { BrowserProfileManager } from './browser-profile.manager';
import { BrowserManager } from './browser.manager';
import { isSessionOwnedBrowserRoot } from './browser-process-identity';

/** Uses an isolated temporary root; never touches real WhatsApp browser profiles. */
describe('BrowserProfileManager migration (phase 2)', () => {
  let root: string;
  let manager: BrowserProfileManager;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'alhakim-phase2-browser-'));
    manager = new BrowserProfileManager(root);
    (manager as unknown as { findSessionBrowserPids: () => Promise<number[]> }).findSessionBrowserPids =
      async () => [];
  });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

  it('preserves existing profile path, lock layout, and lease metadata', async () => {
    expect(manager.getProfilePath('account-a')).toEqual(path.resolve(root, 'account-a'));
    const release = await manager.acquireProfileLease('account-a');
    const owner = JSON.parse(await fs.readFile(
      path.join(root, '.openwa-profile-locks', 'account-a', 'owner.json'), 'utf8',
    )) as {token: string; pid: number; host: string};
    expect(owner.token).toBe(release.ownerToken);
    expect(owner.pid).toBe(process.pid);
    expect(owner.host).toBe(os.hostname());
    await release();
    await expect(manager.assertProfileUnlocked('account-a')).resolves.toBeUndefined();
  });

  it('recognizes all registered drivers even if no selected driver was passed', () => {
    const registered = new BrowserManager().getAllProcessMatchers();
    const matchers = (manager as unknown as {
      recognizedBrowsers: typeof registered;
    }).recognizedBrowsers;
    expect(matchers.map(driver => driver.type)).toEqual(registered.map(driver => driver.type));
    const dir = manager.getProfilePath('account-a');
    const args = `--al-hakim-session=account-a --user-data-dir=${dir}`;
    expect(isSessionOwnedBrowserRoot(`/usr/bin/brave ${args}`, 'account-a', dir, matchers)).toBe(true);
    expect(isSessionOwnedBrowserRoot(`/usr/bin/chromium ${args}`, 'account-a', dir, matchers)).toBe(true);
    expect(isSessionOwnedBrowserRoot(`/usr/bin/google-chrome ${args}`, 'account-a', dir, matchers)).toBe(false);
    expect(isSessionOwnedBrowserRoot(`/usr/bin/untrusted-browser ${args}`, 'account-a', dir, matchers)).toBe(false);
  });

  it('does not permit caller-supplied drivers to override a built-in identity matcher', () => {
    const forgedBrave = { type: 'brave', matchesExecutable: (_command: string) => true };
    const alternate = { type: 'test-browser', matchesExecutable: (cmd: string) => cmd.startsWith('/usr/bin/test-browser ') };
    const extraManager = new BrowserProfileManager(root, [forgedBrave, alternate]);
    const dir = extraManager.getProfilePath('account-a');
    const matchers = (extraManager as unknown as {
      recognizedBrowsers: Array<{ type: string; matchesExecutable: (cmd: string) => boolean }>;
    }).recognizedBrowsers;
    expect(matchers.find(item => item.type === 'brave')!.matchesExecutable('/usr/bin/fake-browser'))
      .toBe(false);
    expect(matchers.map(item => item.type)).toEqual(['brave', 'chromium', 'test-browser']);
    expect(isSessionOwnedBrowserRoot(
      `/usr/bin/test-browser --al-hakim-session=account-a --user-data-dir=${dir}`,
      'account-a', dir, matchers,
    )).toBe(true);
  });

  it('preserves the profile path across independently constructed managers', () => {
    const other = new BrowserProfileManager(root);
    expect(other.getProfilePath('account-a')).toEqual(manager.getProfilePath('account-a'));
  });

  it('does not block an independent session when another lease is held', async () => {
    const releaseA = await manager.acquireProfileLease('account-a');
    const releaseB = await manager.acquireProfileLease('account-b');
    await expect(manager.assertProfileUnlocked('account-a')).rejects.toThrow(/ownership lock/);
    await releaseB();
    await expect(manager.assertProfileUnlocked('account-b')).resolves.toBeUndefined();
    await releaseA();
  });

  it('refuses startup when a marker-only process exists', async () => {
    (manager as unknown as { findSessionBrowserPids: () => Promise<number[]> }).findSessionBrowserPids =
      async () => [4321];
    const logger = {warn: jest.fn(), log: jest.fn()};
    await expect(manager.assertNoConflictingBrowserProcesses('account-a', logger as never))
      .rejects.toThrow(/does not prove/);
  });

  it('refuses lease release and singleton cleanup when an unmarked browser owns the profile', async () => {
    const session = 'unmarked';
    const release = await manager.acquireProfileLease(session);
    const profile = manager.getProfilePath(session);
    (manager as unknown as {inspectAllProcessRecords: () => Promise<unknown[]>}).inspectAllProcessRecords =
      async () => [{pid: 71201, parentPid: 1, commandLine: `/usr/bin/chrome --user-data-dir=${profile}`}];
    await expect(release()).rejects.toThrow(/BROWSER_PROFILE_IN_USE/);
    await expect(manager.assertProfileUnlocked(session)).rejects.toThrow(/ownership lock/);
    await expect(manager.assertNoConflictingBrowserProcesses(session, {warn: jest.fn(), log: jest.fn()} as never))
      .rejects.toThrow(/BROWSER_PROFILE_IN_USE/);
    (manager as unknown as {inspectAllProcessRecords: () => Promise<unknown[]>}).inspectAllProcessRecords =
      async () => [];
    await release();
  });

  it('fails closed on process-scan errors when releasing the lease', async () => {
    const release = await manager.acquireProfileLease('account-a');
    (manager as unknown as { findSessionBrowserPids: () => Promise<number[]> }).findSessionBrowserPids =
      async () => { throw new Error('process enumeration unavailable'); };
    await expect(release()).rejects.toThrow(/process enumeration unavailable/);
    await expect(manager.assertProfileUnlocked('account-a')).rejects.toThrow(/ownership lock/);
    (manager as unknown as { findSessionBrowserPids: () => Promise<number[]> }).findSessionBrowserPids = async () => [];
    await release();
  });
});
