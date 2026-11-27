import { validateReservation } from '../package-store/browser-package-metadata';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { BrowserPackagePaths } from '../package-store/browser-package-paths';
import type { BrowserInstallJob } from '../package-store/browser-install-job';
import { BrowserPackageInstallError } from './browser-package-v2.schema';

/** Durable bounded JSON job journal; never stores the uploaded archive in JSON. */
export class BrowserInstallJobRepository {
  readonly directory: string;
  readonly uploads: string;
  constructor(private readonly paths: BrowserPackagePaths) {
    this.directory = path.join(paths.root, 'jobs');
    this.uploads = path.join(paths.root, 'job-uploads');
  }
  private ensure(): void {
    this.paths.ensurePrivateDirectory(this.directory);
    this.paths.ensurePrivateDirectory(this.uploads);
    if (process.platform !== 'win32') {
      for (const directory of [this.directory, this.uploads]) {
        const st = fs.lstatSync(directory);
        if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0)
          throw new BrowserPackageInstallError('JOB_STORAGE_UNSAFE');
      }
    }
  }
  private safeJobId(jobId: string): void {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(jobId))
      throw new BrowserPackageInstallError('JOB_ID_INVALID');
  }
  uploadPath(id: string): string { this.safeJobId(id); return path.join(this.uploads, `${id}.zip`); }
  private file(id: string): string { this.safeJobId(id); return path.join(this.directory, `${id}.json`); }

  persist(job: BrowserInstallJob, exclusive = false): void {
    this.ensure();
    const destination = this.file(job.id);
    this.paths.assertNoSymlink(destination);
    const temporary = path.join(this.directory, `.${job.id}.${randomUUID()}.tmp`);
    const data = Buffer.from(JSON.stringify(job) + '\n', 'utf8');
    if (data.length > 4096) throw new BrowserPackageInstallError('JOB_METADATA_TOO_LARGE');
    try {
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      if (exclusive) fs.linkSync(temporary, destination);
      else fs.renameSync(temporary, destination);
      try { const fd = fs.openSync(this.directory, 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      } catch (error) { if (process.platform !== 'win32') throw error; }
    } finally {
      try { fs.unlinkSync(temporary); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    }
  }
  update(id: string, fn: (current: BrowserInstallJob) => BrowserInstallJob): BrowserInstallJob {
    this.ensure();
    this.safeJobId(id);
    const lock = path.join(this.directory, `${id}.update-lock`);
    try { fs.mkdirSync(lock, { mode: 0o700 }); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new BrowserPackageInstallError('JOB_UPDATE_BUSY');
      throw e;
    }
    try {
      const current = this.get(id);
      if (!current) throw new BrowserPackageInstallError('JOB_NOT_FOUND');
      const next = fn(current);
      if (next !== current) this.persist(next);
      return next;
    } finally { fs.rmdirSync(lock); }
  }
  get(jobId: string): BrowserInstallJob | null {
    this.ensure();
    const file = this.file(jobId);
    this.paths.assertNoSymlink(file);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(file); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096 || stat.size < 12)
      throw new BrowserPackageInstallError('JOB_METADATA_CORRUPT');
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8')) as BrowserInstallJob;
      if (data.id !== jobId || typeof data.revision !== 'number' || !Number.isSafeInteger(data.revision) ||
          !/^(queued|acquiring-lease|fetching|verifying|staging|publishing|artifact-published|preparing|checking-compatibility|registry-published|complete|ready|blocked|failed|cancel-requested|cancelled|recovery-required)$/.test(data.state) ||
          !data.package || typeof data.package.providerId !== 'string') throw new Error('invalid');
      validateReservation(data.package);
      if (data.artifactPublished !== undefined && data.artifactPublished !== true) throw new Error('invalid artifact publication');
      if (data.readiness !== undefined) {
        const e = data.readiness;
        if (!e || typeof e !== 'object' || !data.artifactPublished ||
            Object.keys(e).some(key => !['hostRunnable', 'declaredProxyMode', 'verifiedNetworkSupport', 'nativeProbe', 'blockers', 'registryGeneration'].includes(key)) ||
            typeof e.hostRunnable !== 'boolean' || !['none', 'host-private-channel-v1'].includes(e.declaredProxyMode) ||
            e.verifiedNetworkSupport !== 'unknown' || e.nativeProbe !== 'not-run' ||
            !Array.isArray(e.blockers) || !e.blockers.length || e.blockers.length > 32 ||
            e.blockers.some(code => typeof code !== 'string' || !/^[A-Z][A-Z0-9_]{2,63}$/.test(code)) ||
            (e.registryGeneration !== undefined && (!Number.isSafeInteger(e.registryGeneration) || e.registryGeneration < 1)))
          throw new Error('invalid installation readiness');
      }
      if (data.state === 'blocked' && (!data.artifactPublished || !data.readiness)) throw new Error('missing blocked evidence');
      // Phase 6 cannot produce a ready result; a corrupt or premature ready journal must fail closed.
      if (data.state === 'ready') throw new Error('ready installation not certified');
      if (data.workerClaimed !== undefined && typeof data.workerClaimed !== 'boolean') throw new Error('invalid worker claim');
      if (data.workspaceBytes !== undefined && (!Number.isSafeInteger(data.workspaceBytes) || data.workspaceBytes < 0))
        throw new Error('invalid workspace reservation');
      if (data.download !== undefined) {
        const d = data.download;
        if (!d || typeof d !== 'object' || !/^[a-z][a-z0-9-]{1,63}$/.test(d.artifactId) ||
            !Number.isSafeInteger(d.attempt) || d.attempt < 1 || d.attempt > 3 ||
            !Number.isSafeInteger(d.bytesReceived) || d.bytesReceived < 0 ||
            (d.totalBytes !== undefined && (!Number.isSafeInteger(d.totalBytes) || d.totalBytes < d.bytesReceived)))
          throw new Error('invalid download progress');
      }
      return data;
    } catch { throw new BrowserPackageInstallError('JOB_METADATA_CORRUPT'); }
  }
  list(): BrowserInstallJob[] {
    this.ensure();
    const files = fs.readdirSync(this.directory).filter(n => /^[0-9a-f-]{36}\.json$/.test(n)).sort();
    if (files.length > 2000) throw new BrowserPackageInstallError('TOO_MANY_INSTALL_JOBS');
    return files.map(f => this.get(f.slice(0, -5))!);
  }
  /**
   * Copy a private multipart upload to its durable journal using asynchronous,
   * fixed-size reads. A failed or changed source is never published. Both the
   * intake and journal undergo independent digest/signature verification.
   */
  async saveUploadFile(jobId: string, source: string, maxBytes: number, expectedSha256: string): Promise<void> {
    this.ensure();
    if (!/^[0-9a-f]{64}$/.test(expectedSha256)) throw new BrowserPackageInstallError('JOB_BUNDLE_HASH_MISMATCH');
    this.paths.assertNoSymlink(source);
    const before = await fs.promises.lstat(source);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 ||
        before.size < 22 || before.size > maxBytes)
      throw new BrowserPackageInstallError('JOB_UPLOAD_INVALID');
    const dest = this.uploadPath(jobId);
    this.paths.assertNoSymlink(dest);
    // Keep incomplete copies out of the final job ZIP path. The already durable
    // queued journal is the owner; interrupted copies are retained for reconciliation.
    const temporary = path.join(this.uploads, `${jobId}.partial`);
    let created = false;
    let published = false;
    const hash = createHash('sha256');
    try {
      const sourceFd = await fs.promises.open(source,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      try {
        const opened = await sourceFd.stat();
        if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
            opened.size !== before.size || opened.nlink !== 1 ||
            opened.mtimeMs !== before.mtimeMs || opened.ctimeMs !== before.ctimeMs)
          throw new BrowserPackageInstallError('JOB_UPLOAD_CHANGED');
        const targetFd = await fs.promises.open(temporary,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
            (fs.constants.O_NOFOLLOW ?? 0), 0o600);
        created = true;
        try {
          const chunk = Buffer.allocUnsafe(256 * 1024);
          let offset = 0;
          while (offset < before.size) {
            const { bytesRead } = await sourceFd.read(chunk, 0,
              Math.min(chunk.length, before.size - offset), offset);
            if (!bytesRead) throw new BrowserPackageInstallError('JOB_UPLOAD_CHANGED');
            hash.update(chunk.subarray(0, bytesRead));
            let written = 0;
            while (written < bytesRead) {
              const result = await targetFd.write(chunk, written, bytesRead - written);
              if (!result.bytesWritten) throw new BrowserPackageInstallError('JOB_UPLOAD_WRITE_FAILED');
              written += result.bytesWritten;
            }
            offset += bytesRead;
          }
          const after = await sourceFd.stat();
          if (after.dev !== before.dev || after.ino !== before.ino ||
              after.size !== before.size || after.mtimeMs !== before.mtimeMs ||
              after.ctimeMs !== before.ctimeMs || after.nlink !== 1)
            throw new BrowserPackageInstallError('JOB_UPLOAD_CHANGED');
          if (hash.digest('hex') !== expectedSha256)
            throw new BrowserPackageInstallError('JOB_BUNDLE_HASH_MISMATCH');
          await targetFd.sync();
        } finally { await targetFd.close(); }
      } finally { await sourceFd.close(); }
      // Exclusive publication; never overwrite a pre-existing job-owned file.
      await fs.promises.link(temporary, dest);
      published = true;
      await fs.promises.unlink(temporary);
      created = false;
      await this.syncUploads();
    } catch (error) {
      try {
        if (published) await fs.promises.unlink(dest);
        if (created) await fs.promises.unlink(temporary);
        if (published || created) await this.syncUploads();
      } catch { throw new BrowserPackageInstallError('JOB_UPLOAD_CLEANUP_FAILED'); }
      // EEXIST may indicate an interrupted earlier write. Preserve the unknown bytes.
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new BrowserPackageInstallError('JOB_UPLOAD_CONFLICT');
      if ((error as NodeJS.ErrnoException).code === 'ENOSPC' || (error as NodeJS.ErrnoException).code === 'EDQUOT')
        throw new BrowserPackageInstallError('INSTALL_SPACE_INSUFFICIENT');
      throw error;
    }
  }

  private async syncUploads(): Promise<void> {
    if (process.platform === 'win32') return; // directory fsync not supported by Node on Windows
    const fd = await fs.promises.open(this.uploads, fs.constants.O_RDONLY |
      (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
    try { await fd.sync(); } finally { await fd.close(); }
  }

  deleteUpload(jobId: string): void {
    const file = this.uploadPath(jobId);
    this.paths.assertNoSymlink(file);
    try { fs.unlinkSync(file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
}
