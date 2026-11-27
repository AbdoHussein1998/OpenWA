import { createHash } from 'node:crypto';
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { privateDirectory, readBackupFile, syncBackupDirectory, writeBackupFile } from '../../../database/authenticated-backup-file';
import { isSafeSessionName } from '../../../common/utils/path-safety';
import { object, requireBackup, type Row } from '../../../modules/infra/proxy-backup-v2.policy';

const MAX_AUTH_BYTES = 24 * 1024 * 1024;
const MAX_AUTH_FILE_BYTES = 1024 * 1024;
const MAX_AUTH_FILES = 20_000;
const fileName = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,199}\.json$/;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
type AuthFile = { name: string; sha256: string; data: string };
type SessionAuth = { id: string; name: string; files: AuthFile[] };

function requireMatchingAccount(bytes: Buffer, session: Row): void {
  const credentials: unknown = JSON.parse(bytes.toString('utf8'));
  requireBackup(object(credentials) && object(credentials.me) && typeof credentials.me.id === 'string',
    'PROXY_BACKUP_AUTH_ACCOUNT_UNVERIFIED');
  const jid = /^(\d+)(?::\d+)?@s\.whatsapp\.net$/.exec(credentials.me.id);
  requireBackup(jid && typeof session.phone === 'string' && jid[1] === session.phone,
    'PROXY_BACKUP_AUTH_ACCOUNT_UNVERIFIED');
}

function assertInventory(sessions: Row[]): Map<string, Row> {
  const rows = new Map<string, Row>();
  for (const row of sessions) {
    requireBackup(isSafeSessionName(row.name) && !rows.has(row.name), 'PROXY_BACKUP_AUTH_SESSION_INVALID');
    rows.set(row.name, row);
  }
  return rows;
}

export async function captureBaileysAuth(root: string, sessions: Row[]): Promise<SessionAuth[]> {
  const identity = await privateDirectory(root, false);
  const rows = assertInventory(sessions);
  const snapshots: SessionAuth[] = [];
  let total = 0;
  let count = 0;
  for (const name of (await readdir(root)).sort()) {
    const session = rows.get(name);
    requireBackup(session && typeof session.id === 'string', 'PROXY_BACKUP_AUTH_SESSION_INVALID');
    const directory = join(root, name);
    const before = await privateDirectory(directory);
    requireBackup(before.dev === identity.dev, 'PROXY_BACKUP_AUTH_STORAGE_UNSAFE');
    const files: AuthFile[] = [];
    for (const name of (await readdir(directory)).sort()) {
      requireBackup(fileName.test(name) && ++count <= MAX_AUTH_FILES, 'PROXY_BACKUP_AUTH_FILE_UNSAFE');
      const bytes = await readBackupFile(join(directory, name), MAX_AUTH_FILE_BYTES, identity.dev);
      try {
        total += bytes.length;
        requireBackup(total <= MAX_AUTH_BYTES, 'PROXY_BACKUP_FILE_TOO_LARGE');
        if (name === 'creds.json') requireMatchingAccount(bytes, session);
        files.push({ name, sha256: hash(bytes), data: bytes.toString('base64') });
      } finally { bytes.fill(0); }
    }
    const after = await privateDirectory(directory);
    requireBackup(before.ino === after.ino && before.dev === after.dev && before.mtimeMs === after.mtimeMs &&
      before.ctimeMs === after.ctimeMs, 'PROXY_BACKUP_FILE_CHANGED');
    if (!files.length && session.phone === null) continue;
    requireBackup(files.some(file => file.name === 'creds.json'), 'PROXY_BACKUP_AUTH_PROFILE_MISSING');
    snapshots.push({ id: session.id, name, files });
  }
  const after = await privateDirectory(root, false);
  requireBackup(identity.ino === after.ino && identity.dev === after.dev && identity.mtimeMs === after.mtimeMs &&
    identity.ctimeMs === after.ctimeMs, 'PROXY_BACKUP_FILE_CHANGED');
  validateBaileysAuth(snapshots, sessions);
  return snapshots;
}

export function validateBaileysAuth(input: unknown, sessions: Row[]): asserts input is SessionAuth[] {
  const rows = assertInventory(sessions);
  const seen = new Set<string>();
  let total = 0;
  let count = 0;
  requireBackup(Array.isArray(input), 'PROXY_BACKUP_AUTH_ARCHIVE_INVALID');
  for (const entry of input) {
    requireBackup(object(entry) && isSafeSessionName(entry.name) && !seen.has(entry.name) &&
      Array.isArray(entry.files) && entry.files.length > 0, 'PROXY_BACKUP_AUTH_SESSION_INVALID');
    const session = rows.get(entry.name);
    requireBackup(session && session.id === entry.id, 'PROXY_BACKUP_AUTH_SESSION_INVALID');
    seen.add(entry.name);
    const seenFiles = new Set<string>();
    for (const file of entry.files) {
      requireBackup(object(file) && typeof file.name === 'string' && fileName.test(file.name) &&
        !seenFiles.has(file.name) && typeof file.data === 'string' && file.data.length <= Math.ceil(MAX_AUTH_FILE_BYTES / 3) * 4 &&
        ++count <= MAX_AUTH_FILES, 'PROXY_BACKUP_AUTH_FILE_UNSAFE');
      seenFiles.add(file.name);
      const bytes = Buffer.from(file.data, 'base64');
      try {
        total += bytes.length;
        requireBackup(bytes.length > 0 && bytes.length <= MAX_AUTH_FILE_BYTES && total <= MAX_AUTH_BYTES &&
          bytes.toString('base64') === file.data && hash(bytes) === file.sha256, 'PROXY_BACKUP_AUTH_ARCHIVE_INVALID');
        if (file.name === 'creds.json') requireMatchingAccount(bytes, session);
      } finally { bytes.fill(0); }
    }
    requireBackup(seenFiles.has('creds.json'), 'PROXY_BACKUP_AUTH_PROFILE_MISSING');
  }
  for (const row of sessions) {
    requireBackup(row.phone === null || (typeof row.name === 'string' && seen.has(row.name)),
      'PROXY_BACKUP_AUTH_PROFILE_MISSING');
  }
}

/** Staging only. The caller owns a new private parent and must validate the authenticated inventory first. */
export async function stageBaileysAuth(root: string, snapshots: SessionAuth[]): Promise<void> {
  await mkdir(root, { mode: 0o700 });
  for (const entry of snapshots) {
    requireBackup(isSafeSessionName(entry.name), 'PROXY_BACKUP_AUTH_SESSION_INVALID');
    const directory = join(root, entry.name);
    await mkdir(directory, { mode: 0o700 });
    for (const file of entry.files) {
      requireBackup(fileName.test(file.name), 'PROXY_BACKUP_AUTH_FILE_UNSAFE');
      const bytes = Buffer.from(file.data, 'base64');
      try { await writeBackupFile(join(directory, file.name), bytes); }
      finally { bytes.fill(0); }
    }
    await syncBackupDirectory(directory);
  }
  await syncBackupDirectory(root);
}
