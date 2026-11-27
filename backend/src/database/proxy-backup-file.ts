import { constants, open, unlink } from 'node:fs/promises';

function requireFile(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Error(code);
}
/** A private local input is still subject to a size limit if it grows after fstat.
 * Whole-file parsing remains intentional; this is not a streaming backup format. */
export async function readPrivateBackupJson(path: string, maxBytes: number): Promise<unknown> {
  requireFile(process.platform !== 'win32', 'PROXY_BACKUP_PRIVATE_FILE_UNSUPPORTED');
  requireFile(Number.isSafeInteger(maxBytes) && maxBytes > 0, 'PROXY_BACKUP_FILE_LIMIT_INVALID');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    requireFile(stat.isFile() && (stat.mode & 0o077) === 0, 'PROXY_BACKUP_PRIVATE_FILE_REQUIRED');
    requireFile(stat.size <= maxBytes, 'PROXY_BACKUP_FILE_TOO_LARGE');
    const bytes = Buffer.alloc(stat.size);
    const extra = Buffer.alloc(1);
    try {
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        requireFile(bytesRead > 0, 'PROXY_BACKUP_FILE_CHANGED');
        offset += bytesRead;
      }
      const tail = await handle.read(extra, 0, 1, offset);
      const after = await handle.stat();
      requireFile(after.size <= maxBytes, 'PROXY_BACKUP_FILE_TOO_LARGE');
      requireFile(tail.bytesRead === 0 && after.size === stat.size && after.mtimeMs === stat.mtimeMs &&
        after.ctimeMs === stat.ctimeMs && (after.mode & 0o077) === 0, 'PROXY_BACKUP_FILE_CHANGED');
      return JSON.parse(bytes.toString('utf8'));
    } finally { bytes.fill(0); extra.fill(0); }
  } finally { await handle.close(); }
}

/** Exclusive creation in a trusted, private parent directory. Never overwrite an earlier backup. */
export async function writePrivateBackupJson(path: string, value: unknown, maxBytes: number): Promise<void> {
  requireFile(process.platform !== 'win32', 'PROXY_BACKUP_PRIVATE_FILE_UNSUPPORTED');
  const content = JSON.stringify(value);
  requireFile(typeof content === 'string' && Buffer.byteLength(content) <= maxBytes, 'PROXY_BACKUP_FILE_TOO_LARGE');
  const handle = await open(path, 'wx', 0o600);
  try { await handle.writeFile(content, 'utf8'); await handle.sync(); }
  catch (error) { await handle.close(); await unlink(path); throw error; }
  await handle.close();
}
