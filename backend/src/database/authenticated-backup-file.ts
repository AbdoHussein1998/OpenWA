import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { constants, link, lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { requireBackup } from '../modules/infra/proxy-backup-v2.policy';

const MAGIC = Buffer.from('OPENWA-AUTH-V3\0');
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
export const AUTH_BACKUP_LIMIT = 64 * 1024 * 1024;

async function assertPrivateAncestors(path: string): Promise<void> {
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const info = await lstat(parent);
    requireBackup(info.isDirectory() && !info.isSymbolicLink() &&
      (info.uid === 0 || info.uid === process.getuid?.()) &&
      ((info.mode & 0o022) === 0 || (info.mode & 0o1000) !== 0), 'PROXY_BACKUP_AUTH_STORAGE_UNSAFE');
    if (dirname(parent) === parent) return;
  }
}

export async function privateDirectory(path: string, ownerOnly = true) {
  requireBackup(process.platform === 'linux' && isAbsolute(path) && resolve(path) === path && !path.includes('\0'),
    'PROXY_BACKUP_AUTH_STORAGE_UNSUPPORTED');
  requireBackup(await realpath(path) === path, 'PROXY_BACKUP_AUTH_STORAGE_UNSAFE');
  await assertPrivateAncestors(path);
  const info = await lstat(path);
  requireBackup(info.isDirectory() && info.uid === process.getuid?.() &&
    (info.mode & (ownerOnly ? 0o077 : 0o022)) === 0, 'PROXY_BACKUP_AUTH_STORAGE_UNSAFE');
  return info;
}

export async function readBackupFile(path: string, limit: number, expectedDevice?: number): Promise<Buffer> {
  requireBackup(process.platform === 'linux' && isAbsolute(path) && resolve(path) === path &&
    await realpath(path) === path, 'PROXY_BACKUP_AUTH_STORAGE_UNSAFE');
  await assertPrivateAncestors(path);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer | undefined;
  try {
    const before = await handle.stat();
    requireBackup(before.isFile() && before.nlink === 1 && before.uid === process.getuid?.() &&
      (before.mode & (expectedDevice === undefined ? 0o077 : 0o022)) === 0 &&
      (expectedDevice === undefined || before.dev === expectedDevice),
      'PROXY_BACKUP_AUTH_FILE_UNSAFE');
    requireBackup(before.size > 0 && before.size <= limit, 'PROXY_BACKUP_FILE_TOO_LARGE');
    bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      requireBackup(bytesRead > 0, 'PROXY_BACKUP_FILE_CHANGED');
      offset += bytesRead;
    }
    const after = await handle.stat();
    const current = await lstat(path);
    requireBackup(after.size === before.size && after.mtimeMs === before.mtimeMs &&
      after.ctimeMs === before.ctimeMs && after.nlink === 1 && current.dev === before.dev && current.ino === before.ino,
      'PROXY_BACKUP_FILE_CHANGED');
    return bytes;
  } catch (error) {
    bytes?.fill(0);
    throw error;
  } finally {
    await handle.close();
  }
}

export async function syncBackupDirectory(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await handle.sync(); }
  finally { await handle.close(); }
}

export async function writeBackupFile(path: string, bytes: Buffer): Promise<void> {
  const handle = await open(path, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function publishEncryptedBackup(path: string, bytes: Buffer): Promise<void> {
  const parent = dirname(path);
  await privateDirectory(parent);
  requireBackup(isAbsolute(path) && resolve(path) === path, 'PROXY_BACKUP_AUTH_STORAGE_UNSAFE');
  const scratch = await mkdtemp(join(parent, '.openwa-encrypt-'));
  try {
    const temporary = join(scratch, 'encrypted');
    await writeBackupFile(temporary, bytes);
    // A hard link publishes atomically and refuses an existing destination.
    await link(temporary, path);
    await syncBackupDirectory(parent);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export function sealAuthBackup(plain: Buffer, key: Buffer): Buffer {
  requireBackup(key.length === 32, 'PROXY_BACKUP_AUTH_KEY_INVALID');
  requireBackup(plain.length > 0 && plain.length <= AUTH_BACKUP_LIMIT, 'PROXY_BACKUP_FILE_TOO_LARGE');
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(MAGIC);
  return Buffer.concat([MAGIC, nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

export function openAuthBackup(encrypted: Buffer, key: Buffer): Buffer {
  requireBackup(key.length === 32, 'PROXY_BACKUP_AUTH_KEY_INVALID');
  const start = MAGIC.length + NONCE_BYTES;
  const end = encrypted.length - TAG_BYTES;
  requireBackup(end > start && end - start <= AUTH_BACKUP_LIMIT && encrypted.subarray(0, MAGIC.length).equals(MAGIC),
    'PROXY_BACKUP_AUTH_ARCHIVE_INVALID');
  const decipher = createDecipheriv('aes-256-gcm', key, encrypted.subarray(MAGIC.length, start));
  decipher.setAAD(MAGIC);
  decipher.setAuthTag(encrypted.subarray(end));
  const plain = decipher.update(encrypted.subarray(start, end));
  try {
    // Nothing may parse or write the plaintext until the tag has verified.
    decipher.final();
    return plain;
  } catch {
    plain.fill(0);
    throw new Error('PROXY_BACKUP_AUTH_ARCHIVE_INVALID');
  }
}

export const AUTH_BACKUP_FILE_LIMIT = AUTH_BACKUP_LIMIT + MAGIC.length + NONCE_BYTES + TAG_BYTES;
