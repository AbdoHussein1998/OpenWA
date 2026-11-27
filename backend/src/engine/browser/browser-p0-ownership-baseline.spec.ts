import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserManager } from './browser.manager';
import { BrowserProfileManager } from './browser-profile.manager';
import { isSessionOwnedBrowserRoot, planOwnedBrowserTree } from './browser-process-identity';
import { browserP0ProcessFixtures } from './testing/browser-p0-process.fixtures';

/**
 * P0 behavior freeze: these are safety invariants, not new browser behavior.
 * No Puppeteer instance is started and no real session/process is inspected.
 */
describe('P0 browser ownership regression baseline', () => {
  const matchers = new BrowserManager().getAllProcessMatchers();

  it.each(browserP0ProcessFixtures)(
    'recognizes and plans only its exact process tree: $name',
    fixture => {
      expect(isSessionOwnedBrowserRoot(
        fixture.root.commandLine, fixture.sessionId, fixture.profilePath,
        matchers, fixture.windows,
      )).toBe(true);
      const tree = planOwnedBrowserTree(
        fixture.records, fixture.rootPid, fixture.sessionId, fixture.profilePath,
        matchers, fixture.windows,
      );
      expect(tree.map(record => record.pid)).toEqual(fixture.expectedOwnedTreePids);
      expect(tree.map(record => record.pid)).not.toContain(
        fixture.rootPid === 7100 ? 7103 : fixture.rootPid === 7200 ? 7202 : 7302,
      );
    },
  );

  it.each(browserP0ProcessFixtures)(
    'fails closed on mismatched session or user-data directory: $name',
    fixture => {
      expect(isSessionOwnedBrowserRoot(
        fixture.root.commandLine, 'not-the-session', fixture.profilePath,
        matchers, fixture.windows,
      )).toBe(false);
      expect(isSessionOwnedBrowserRoot(
        fixture.root.commandLine, fixture.sessionId,
        `${fixture.profilePath}-another`, matchers, fixture.windows,
      )).toBe(false);
      expect(() => planOwnedBrowserTree(
        fixture.records, fixture.rootPid, fixture.sessionId,
        `${fixture.profilePath}-another`, matchers, fixture.windows,
      )).toThrow(/identity mismatch/);
    },
  );

  it('does not accept unregistered binaries because their flags mention Chromium or Brave', () => {
    const profile = '/app/data/browser-profiles/account-a';
    const spoof = `/usr/bin/untrusted-browser --al-hakim-session=account-a --user-data-dir=${profile} --caption=brave --fallback=chromium`;
    expect(isSessionOwnedBrowserRoot(spoof, 'account-a', profile, matchers, false)).toBe(false);
  });

  it('rejects another session marker inside the descendant tree', () => {
    const fixture = browserP0ProcessFixtures[2];
    const records = [...fixture.records, {
      pid: 7303, parentPid: 7301,
      commandLine: '/usr/bin/chromium --type=renderer --al-hakim-session=account-b',
    }];
    expect(() => planOwnedBrowserTree(
      records, fixture.rootPid, fixture.sessionId, fixture.profilePath, matchers, false,
    )).toThrow(/different session/);
  });
});

describe('P0 profile ownership and original-directory preservation', () => {
  let root: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'openwa-browser-p0-'));
  });
  afterEach(async () => {
    await fs.rm(root, { force: true, recursive: true });
  });

  it('keeps the original profile intact while a competing manager cannot acquire its lease', async () => {
    const first = new BrowserProfileManager(root);
    const second = new BrowserProfileManager(root);
    const firstProfile = first.getProfilePath('account-a');
    await fs.mkdir(firstProfile);
    await fs.writeFile(path.join(firstProfile, 'Cookies'), 'synthetic-auth-placeholder');
    const release = await first.acquireProfileLease('account-a');
    try {
      await expect(second.acquireProfileLease('account-a')).rejects.toThrow();
      expect(await fs.readFile(path.join(firstProfile, 'Cookies'), 'utf8'))
        .toBe('synthetic-auth-placeholder');
      expect(await fs.readFile(path.join(root, '.openwa-profile-locks', 'account-a', 'owner.json'), 'utf8'))
        .toContain(release.ownerToken);
    } finally {
      // Never invoke OS process cleanup: the fixture only tests the lease format.
      (first as unknown as { findSessionBrowserPids: () => Promise<number[]> }).findSessionBrowserPids = async () => [];
      (first as unknown as { inspectAllProcessRecords: () => Promise<unknown[]> }).inspectAllProcessRecords = async () => [];
      await release();
    }
    await expect(second.assertProfileUnlocked('account-a')).resolves.toBeUndefined();
    expect(await fs.readFile(path.join(firstProfile, 'Cookies'), 'utf8'))
      .toBe('synthetic-auth-placeholder');
  });

  it.each(['../escape', 'name/slash', 'name\\backslash', '', 'x'.repeat(51)])(
    'rejects unsafe session profile names without creating them (%p)',
    value => {
      expect(() => new BrowserProfileManager(root).getProfilePath(value)).toThrow(/Unsafe/);
    },
  );
});
