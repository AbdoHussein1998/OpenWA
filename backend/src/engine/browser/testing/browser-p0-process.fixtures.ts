import type { BrowserProcessRecord } from '../browser-process-identity';

/**
 * P0 regression fixtures only. These are synthetic process inventories;
 * tests MUST NOT enumerate or terminate host processes or read real sessions.
 * `windows` is explicit so Linux CI can exercise Windows command lines.
 */
export interface BrowserProcessBaselineFixture {
  readonly name: string;
  readonly windows: boolean;
  readonly sessionId: string;
  readonly profilePath: string;
  readonly rootPid: number;
  readonly root: BrowserProcessRecord;
  readonly records: readonly BrowserProcessRecord[];
  readonly expectedOwnedTreePids: readonly number[];
}

const lease = '00000000-0000-4000-8000-000000000001';

export const browserP0ProcessFixtures: readonly BrowserProcessBaselineFixture[] = Object.freeze([
  {
    name: 'Linux Brave — original persistent profile',
    windows: false,
    sessionId: 'account-a',
    profilePath: '/var/lib/openwa/brave-profiles/account-a',
    rootPid: 7100,
    root: {
      pid: 7100,
      parentPid: 1,
      commandLine: `/usr/bin/brave-browser --al-hakim-session=account-a --al-hakim-lease=${lease} --user-data-dir=/var/lib/openwa/brave-profiles/account-a`,
    },
    records: [
      {
        pid: 7100,
        parentPid: 1,
        commandLine: `/usr/bin/brave-browser --al-hakim-session=account-a --al-hakim-lease=${lease} --user-data-dir=/var/lib/openwa/brave-profiles/account-a`,
      },
      { pid: 7101, parentPid: 7100, commandLine: '/usr/bin/brave-browser --type=renderer' },
      { pid: 7102, parentPid: 7101, commandLine: '/usr/bin/brave-browser --type=utility' },
      { pid: 7103, parentPid: 1, commandLine: '/usr/bin/brave-browser --al-hakim-session=another --user-data-dir=/tmp/another' },
    ],
    expectedOwnedTreePids: [7102, 7101, 7100],
  },
  {
    name: 'Windows Brave — quoted executable and profile path',
    windows: true,
    sessionId: 'account-a',
    profilePath: 'C:\\Users\\Example\\AppData\\Local\\OpenWA Profiles\\account-a',
    rootPid: 7200,
    root: {
      pid: 7200,
      parentPid: 4,
      commandLine: `"C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe" --al-hakim-session=account-a --al-hakim-lease=${lease} --user-data-dir="C:\\Users\\Example\\AppData\\Local\\OpenWA Profiles\\account-a"`,
    },
    records: [
      {
        pid: 7200,
        parentPid: 4,
        commandLine: `"C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe" --al-hakim-session=account-a --al-hakim-lease=${lease} --user-data-dir="C:\\Users\\Example\\AppData\\Local\\OpenWA Profiles\\account-a"`,
      },
      { pid: 7201, parentPid: 7200, commandLine: '"C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe" --type=renderer' },
      { pid: 7202, parentPid: 4, commandLine: '"C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe" --al-hakim-session=other' },
    ],
    expectedOwnedTreePids: [7201, 7200],
  },
  {
    name: 'Linux container Chromium — isolated /app/data volume',
    windows: false,
    sessionId: 'account-a',
    profilePath: '/app/data/browser-profiles/account-a',
    rootPid: 7300,
    root: {
      pid: 7300,
      parentPid: 1,
      commandLine: `/usr/bin/chromium --al-hakim-session=account-a --al-hakim-lease=${lease} --user-data-dir=/app/data/browser-profiles/account-a`,
    },
    records: [
      {
        pid: 7300,
        parentPid: 1,
        commandLine: `/usr/bin/chromium --al-hakim-session=account-a --al-hakim-lease=${lease} --user-data-dir=/app/data/browser-profiles/account-a`,
      },
      { pid: 7301, parentPid: 7300, commandLine: '/usr/bin/chromium --type=renderer' },
      { pid: 7302, parentPid: 1, commandLine: '/usr/bin/chromium --al-hakim-session=account-b --user-data-dir=/app/data/browser-profiles/account-b' },
    ],
    expectedOwnedTreePids: [7301, 7300],
  },
]);
