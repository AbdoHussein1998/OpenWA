import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAuthBackup, publishEncryptedBackup, readBackupFile, sealAuthBackup } from './authenticated-backup-file';

describe('authenticated backup envelope', () => {
  const key = Buffer.alloc(32, 17);
  const bytes = Buffer.from('synthetic fixture, no credentials');

  it('authenticates the entire payload and refuses modified bytes and a different key', () => {
    const encrypted = sealAuthBackup(bytes, key);
    expect(encrypted).not.toEqual(sealAuthBackup(bytes, key));
    expect(encrypted.includes(bytes)).toBe(false);
    expect(openAuthBackup(encrypted, key)).toEqual(bytes);
    expect(() => openAuthBackup(encrypted, Buffer.alloc(32, 18))).toThrow('PROXY_BACKUP_AUTH_ARCHIVE_INVALID');
    const altered = Buffer.from(encrypted);
    altered[altered.length - 1] ^= 1;
    expect(() => openAuthBackup(altered, key)).toThrow('PROXY_BACKUP_AUTH_ARCHIVE_INVALID');
    expect(() => openAuthBackup(encrypted.subarray(0, -1), key)).toThrow('PROXY_BACKUP_AUTH_ARCHIVE_INVALID');
  });

  (process.platform === 'linux' ? it : it.skip)('publishes a private complete file without replacing an earlier backup', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openwa-auth-backup-'));
    try {
      const path = join(root, 'backup');
      const first = sealAuthBackup(bytes, key);
      await publishEncryptedBackup(path, first);
      await expect(publishEncryptedBackup(path, sealAuthBackup(bytes, key))).rejects.toMatchObject({ code: 'EEXIST' });
      expect(await readFile(path)).toEqual(first);
      expect(await readBackupFile(path, first.length)).toEqual(first);
      await expect(readBackupFile(path, first.length - 1)).rejects.toThrow('PROXY_BACKUP_FILE_TOO_LARGE');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
