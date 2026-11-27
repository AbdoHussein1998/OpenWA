import * as fs from 'node:fs';
import * as path from 'node:path';

/** Shared Phase P8 recovery-journal IO guard. This does not validate journal schema. */
export const MAX_BROWSER_SWITCH_JOURNAL_BYTES = 64 * 1024;

/**
 * Reject symlink components in the persistent journal path. A missing path is
 * allowed during first boot, but non-directory ancestors are never allowed.
 * This is single-host defense in depth, not protection from an attacker with
 * the same OS identity who can race filesystem operations.
 */
export function assertSafeBrowserSwitchJournalPath(filename: string): void {
  const absolute = path.resolve(filename);
  let cursor = path.parse(absolute).root;
  const segments = absolute.slice(cursor.length).split(path.sep).filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (stat.isSymbolicLink() || (i < segments.length - 1 && !stat.isDirectory()) ||
        (i === segments.length - 1 && !stat.isFile())) {
      throw new Error('Unsafe browser switch journal path');
    }
  }
}

/** Read bounded, regular-file JSON; return null ONLY when the file is absent. */
export function readSafeBrowserSwitchJournalJson(filename: string): unknown | null {
  assertSafeBrowserSwitchJournalPath(filename);
  let fd: number;
  try {
    fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size < 2 || stat.size > MAX_BROWSER_SWITCH_JOURNAL_BYTES) {
      throw new Error('Invalid browser switch journal file size/type');
    }
    const content = fs.readFileSync(fd, 'utf8');
    if (Buffer.byteLength(content, 'utf8') > MAX_BROWSER_SWITCH_JOURNAL_BYTES) {
      throw new Error('Browser switch journal exceeds size limit');
    }
    return JSON.parse(content) as unknown;
  } finally {
    fs.closeSync(fd);
  }
}
