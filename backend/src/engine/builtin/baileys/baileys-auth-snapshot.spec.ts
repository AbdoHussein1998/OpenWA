import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { captureBaileysAuth, stageBaileysAuth, validateBaileysAuth } from './baileys-auth-snapshot';

const rows = [{ id: 'fixture-session-id', name: 'fixture', phone: '12345678' }];

(process.platform === 'linux' ? describe : describe.skip)('Baileys auth snapshot on private Linux storage', () => {
  let root: string;
  let source: string;
  let session: string;
  const fixture = JSON.stringify({ me: { id: '12345678:2@s.whatsapp.net' }, data: 'synthetic' });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'openwa-auth-snapshot-'));
    source = join(root, 'source');
    session = join(source, 'fixture');
    await mkdir(source, { mode: 0o700 });
    await mkdir(session, { mode: 0o700 });
    await writeFile(join(session, 'creds.json'), fixture, { mode: 0o600 });
  });

  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it('checks account binding, file hashes and relative names before staging', async () => {
    const snapshot = await captureBaileysAuth(source, rows);
    const output = join(root, 'staged');
    validateBaileysAuth(snapshot, rows);
    await stageBaileysAuth(output, snapshot);
    expect(await readFile(join(output, 'fixture', 'creds.json'), 'utf8')).toBe(fixture);
    expect(await readdir(output)).toEqual(['fixture']);
    expect(() => validateBaileysAuth(snapshot, [{ ...rows[0], phone: '999999' }])).toThrow('PROXY_BACKUP_AUTH_ACCOUNT_UNVERIFIED');
    snapshot[0].files[0].name = '../creds.json';
    expect(() => validateBaileysAuth(snapshot, rows)).toThrow('PROXY_BACKUP_AUTH_FILE_UNSAFE');
  });

  it('fences missing credentials and refuses symlinks into another root', async () => {
    await rm(join(session, 'creds.json'));
    await expect(captureBaileysAuth(source, rows)).rejects.toThrow('PROXY_BACKUP_AUTH_PROFILE_MISSING');
    const other = join(root, 'other.json');
    await writeFile(other, fixture, { mode: 0o600 });
    await symlink(other, join(session, 'creds.json'));
    await expect(captureBaileysAuth(source, rows)).rejects.toThrow('PROXY_BACKUP_AUTH_STORAGE_UNSAFE');
  });
});
