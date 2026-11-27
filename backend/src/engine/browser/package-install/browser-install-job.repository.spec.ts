import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { BrowserPackagePaths } from '../package-store/browser-package-paths';
import { BrowserInstallJobRepository } from './browser-install-job.repository';

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
describe('durable installation upload handoff', () => {
  async function fixture(test: (repository: BrowserInstallJobRepository, source: string, bytes: Buffer) => Promise<void>) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-job-copy-'));
    try {
      const bytes = Buffer.alloc(700_000, 37); // multiple copy chunks
      const source = path.join(folder, 'input.zip');
      fs.writeFileSync(source, bytes, { mode: 0o600 });
      await test(new BrowserInstallJobRepository(new BrowserPackagePaths(path.join(folder, 'store'))), source, bytes);
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  }
  it('publishes only the complete digest-matching copy and survives source cleanup', async () => fixture(async (repo, source, bytes) => {
    const id = randomUUID();
    await repo.saveUploadFile(id, source, bytes.length, digest(bytes));
    fs.unlinkSync(source);
    assert.deepEqual(fs.readFileSync(repo.uploadPath(id)), bytes);
    assert.deepEqual(fs.readdirSync(repo.uploads), [`${id}.zip`]);
    assert.equal(fs.statSync(repo.uploadPath(id)).nlink, 1);
  }));
  it('removes failed partial copies and does not publish a mismatched digest', async () => fixture(async (repo, source, bytes) => {
    await assert.rejects(repo.saveUploadFile(randomUUID(), source, bytes.length, '0'.repeat(64)),
      (e: any) => e.code === 'JOB_BUNDLE_HASH_MISMATCH');
    assert.deepEqual(fs.readdirSync(repo.uploads), []);
    assert.deepEqual(fs.readFileSync(source), bytes);
  }));
  it('never overwrites an existing durable ZIP or unknown partial copy', async () => fixture(async (repo, source, bytes) => {
    const id = randomUUID();
    await repo.saveUploadFile(id, source, bytes.length, digest(bytes));
    await assert.rejects(repo.saveUploadFile(id, source, bytes.length, digest(bytes)), (e: any) => e.code === 'JOB_UPLOAD_CONFLICT');
    assert.deepEqual(fs.readFileSync(repo.uploadPath(id)), bytes);
    const other = randomUUID();
    const partial = path.join(repo.uploads, `${other}.partial`);
    fs.writeFileSync(partial, 'previous write', { mode: 0o600 });
    await assert.rejects(repo.saveUploadFile(other, source, bytes.length, digest(bytes)), (e: any) => e.code === 'JOB_UPLOAD_CONFLICT');
    assert.equal(fs.readFileSync(partial, 'utf8'), 'previous write');
    assert.equal(fs.existsSync(repo.uploadPath(other)), false);
  }));
  it('rejects a permissive journal directory on Unix', async () => fixture(async (repo, source, bytes) => {
    if (process.platform === 'win32') return;
    repo.list();
    fs.chmodSync(repo.uploads, 0o755);
    await assert.rejects(repo.saveUploadFile(randomUUID(), source, bytes.length, digest(bytes)), (e: any) => e.code === 'JOB_STORAGE_UNSAFE');
  }));
});
