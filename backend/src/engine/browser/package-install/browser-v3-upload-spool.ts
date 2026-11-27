import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import { V3_MAX_COMPRESSED_BYTES } from './browser-package-v3.schema';
import { browserUploadPlatformPolicy } from './browser-upload-platform-policy';
import { BrowserPackageInstallError } from './browser-package-v2.schema';

export function configuredBrowserUploadLimit(): number {
  const text = process.env.BROWSER_PLUGIN_V3_MAX_UPLOAD_BYTES;
  if (text === undefined) return V3_MAX_COMPRESSED_BYTES;
  const bytes = Number(text);
  if (!/^[1-9][0-9]*$/.test(text) || !Number.isSafeInteger(bytes) || bytes < 1024 || bytes > V3_MAX_COMPRESSED_BYTES)
    throw new BrowserPackageInstallError('UPLOAD_SPOOL_CONFIGURATION_INVALID');
  return bytes;
}

export function configuredBrowserUploadSlots(): number {
  const count = Number(process.env.BROWSER_PLUGIN_V3_UPLOAD_SLOTS ?? '2');
  if (!Number.isSafeInteger(count) || count < 1 || count > 4)
    throw new BrowserPackageInstallError('UPLOAD_SPOOL_CONFIGURATION_INVALID');
  return count;
}

/**
 * Shared, bounded spool admission. Each slot is an exclusive O_EXCL lock file.
 * Locks survive a crash deliberately: startup never steals an orphaned slot
 * while a previous worker might still be copying/installing its upload.
 * All API workers must mount the SAME configured local spool directory.
 */
export class BrowserV3UploadSpool {
  readonly root: string;
  readonly slots: number;
  readonly maxUploadBytes: number;
  constructor(options: { root?: string; slots?: number; maxUploadBytes?: number } = {}) {
    this.root = options.root ?? process.env.BROWSER_PLUGIN_V3_SPOOL_ROOT ??
      path.join(os.tmpdir(), 'openwa-browser-v3-spool');
    const count = options.slots ?? configuredBrowserUploadSlots();
    if (!path.isAbsolute(this.root) || !Number.isSafeInteger(count) || count < 1 || count > 4)
      throw new BrowserPackageInstallError('UPLOAD_SPOOL_CONFIGURATION_INVALID');
    this.root = path.resolve(this.root);
    this.slots = count;
    this.maxUploadBytes = options.maxUploadBytes ?? configuredBrowserUploadLimit();
    if (!Number.isSafeInteger(this.maxUploadBytes) || this.maxUploadBytes < 1024 || this.maxUploadBytes > V3_MAX_COMPRESSED_BYTES)
      throw new BrowserPackageInstallError('UPLOAD_SPOOL_CONFIGURATION_INVALID');
  }
  private ensure(create = true): void {
    // Node's Unix mode bits do not prove Windows ACL isolation.
    const platform = browserUploadPlatformPolicy();
    if (platform.blocker)
      throw new BrowserPackageInstallError(platform.blocker);
    // Must not follow an attacker-controlled symlink even in an existing root.
    let ancestor = path.resolve(this.root);
    while (true) {
      try {
        const info = fs.lstatSync(ancestor);
        if (info.isSymbolicLink() || !info.isDirectory())
          throw new BrowserPackageInstallError('UPLOAD_SPOOL_UNSAFE');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    if (create) fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const actual = fs.lstatSync(this.root);
    if (!actual.isDirectory() || actual.isSymbolicLink() ||
        ((actual.mode & 0o077) !== 0 || actual.uid !== process.getuid?.()))
      throw new BrowserPackageInstallError('UPLOAD_SPOOL_UNSAFE');
  }
  claim(): { location: string; slot: string; token: string } {
    this.ensure();
    for (let n = 0; n < this.slots; n++) {
      const slot = path.join(this.root, `slot-${n}.lock`);
      let fd: number;
      try { fd = fs.openSync(slot, 'wx', 0o600); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
      const token = randomUUID();
      const location = path.join(this.root, token + '.zip');
      try {
        try {
          fs.writeFileSync(fd, `${token}\n`);
          fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        this.syncDirectory();
        // Reserving capacity at admission ensures simultaneous slot holders
        // cannot overcommit shared available disk by more than one slot.
        const stat = fs.statfsSync(this.root);
        const free = Number(stat.bavail) * Number(stat.bsize);
        const reserved = this.slots * this.maxUploadBytes;
        if (!Number.isSafeInteger(free) || free < reserved)
          throw new BrowserPackageInstallError('UPLOAD_SPOOL_SPACE_INSUFFICIENT');
        return { location, slot, token };
      } catch (error) {
        try { fs.unlinkSync(slot); this.syncDirectory(); }
        catch { throw new BrowserPackageInstallError('UPLOAD_SPOOL_CLEANUP_FAILED'); }
        throw error;
      }
    }
    throw new BrowserPackageInstallError('UPLOAD_SPOOL_FULL');
  }
  private syncDirectory(): void {
    const fd = fs.openSync(this.root,
      fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  assertReceipt(location: string | undefined, slot: string | undefined, token: string | undefined): void {
    this.ensure();
    if (!location || !slot || !token || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(token) ||
        path.dirname(location) !== this.root ||
        path.dirname(slot) !== this.root ||
        path.basename(location) !== `${token}.zip` ||
        !/^slot-[0-3]\.lock$/.test(path.basename(slot)))
      throw new BrowserPackageInstallError('UPLOAD_SPOOL_INVALID_RECEIPT');
    // Prevent a late cleanup callback from releasing a different worker's slot.
    let current: string;
    let fd: number;
    try {
      const stat = fs.lstatSync(slot);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 64 ||
          stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
        throw new BrowserPackageInstallError('UPLOAD_SPOOL_SLOT_UNSAFE');
      fd = fs.openSync(slot, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1 || opened.size > 64)
          throw new BrowserPackageInstallError('UPLOAD_SPOOL_SLOT_UNSAFE');
        current = fs.readFileSync(fd, 'utf8');
      }
      finally { fs.closeSync(fd); }
    } catch (error) {
      if (error instanceof BrowserPackageInstallError) throw error;
      throw new BrowserPackageInstallError('UPLOAD_SPOOL_SLOT_MISSING');
    }
    if (current !== `${token}\n`)
      throw new BrowserPackageInstallError('UPLOAD_SPOOL_SLOT_CHANGED');
  }
  release(location: string | undefined, slot: string | undefined, token: string | undefined): void {
    this.assertReceipt(location, slot, token);
    // Never recurse or follow links. If the upload was replaced with a symlink,
    // unlinking the directory entry is still safe (does not follow the target).
    for (const file of [location!, slot!]) {
      try { fs.unlinkSync(file); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    this.syncDirectory();
  }

  /** Offline only. Never use PID or age to infer death across container namespaces. */
  recoverOffline(options: { apply?: boolean; allWorkersStopped?: boolean } = {}): readonly string[] {
    if (options.apply && options.allWorkersStopped !== true)
      throw new BrowserPackageInstallError('UPLOAD_SPOOL_OFFLINE_CONFIRMATION_REQUIRED');
    try { this.ensure(false); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    const names = fs.readdirSync(this.root).sort();
    if (names.length > 4096) throw new BrowserPackageInstallError('UPLOAD_SPOOL_RECOVERY_UNSAFE');
    for (const name of names) {
      const info = fs.lstatSync(path.join(this.root, name));
      if (!/^(?:slot-[0-3]\.lock|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.zip)$/.test(name) ||
          !info.isFile() || info.isSymbolicLink() || info.nlink !== 1 ||
          info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
        throw new BrowserPackageInstallError('UPLOAD_SPOOL_RECOVERY_UNSAFE');
    }
    // Only delete ZIPs whose exact names are bound to a validated slot token.
    // Pre-upgrade spools used independent ZIP names: keep those bytes for manual
    // reconciliation instead of guessing which slot owned an archive.
    const tokens = new Set<string>();
    for (const name of names.filter(n => n.endsWith('.lock'))) {
      const file = path.join(this.root, name);
      const stat = fs.lstatSync(file);
      if (stat.size > 64) throw new BrowserPackageInstallError('UPLOAD_SPOOL_RECOVERY_UNSAFE');
      const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      let value: string;
      try {
        const actual = fs.fstatSync(fd);
        if (!actual.isFile() || actual.dev !== stat.dev || actual.ino !== stat.ino || actual.nlink !== 1 || actual.size > 64)
          throw new BrowserPackageInstallError('UPLOAD_SPOOL_RECOVERY_UNSAFE');
        value = fs.readFileSync(fd, 'utf8');
      } finally { fs.closeSync(fd); }
      if (!value) continue; // crash after O_EXCL but before the token was written
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\n$/.test(value) || tokens.has(value.trim()))
        throw new BrowserPackageInstallError('UPLOAD_SPOOL_RECOVERY_UNSAFE');
      tokens.add(value.trim());
    }
    if (names.some(n => n.endsWith('.zip') && !tokens.has(n.slice(0, -4))))
      throw new BrowserPackageInstallError('UPLOAD_SPOOL_RECOVERY_UNSAFE');
    if (options.apply) {
      // Remove upload bytes first, then release locks. Never inspect/delete job-uploads or artifacts.
      for (const name of [...names.filter(n => n.endsWith('.zip')), ...names.filter(n => n.endsWith('.lock'))])
        fs.unlinkSync(path.join(this.root, name));
      this.syncDirectory();
    }
    return names;
  }
}

interface IncomingUpload { readonly stream: NodeJS.ReadableStream; }
export interface UploadReceipt { readonly path: string; readonly spoolSlot: string; readonly spoolToken: string; readonly size: number; }
type UploadRequest = Partial<Pick<EventEmitter, 'once' | 'off'>> & {
  readonly aborted?: boolean; readonly complete?: boolean; readonly destroyed?: boolean;
  readonly res?: Partial<Pick<EventEmitter, 'once' | 'off'>> & { readonly destroyed?: boolean; readonly writableEnded?: boolean };
};
interface PendingUpload { receipt: UploadReceipt; detach: () => void; }

/** Multer storage never buffers the archive in NestJS process memory. */
export class BrowserV3UploadStorage {
  private readonly pending = new WeakMap<object, PendingUpload>();
  private readonly writing = new WeakSet<object>();
  constructor(readonly spool = new BrowserV3UploadSpool(),
    private readonly onCleanupError: () => void = () => undefined) {}

  /** Transfer the exact request-owned receipt to the controller before copying it. */
  takeOwnership(request: object, receipt: Partial<UploadReceipt>): UploadReceipt {
    const pending = this.pending.get(request);
    if (!pending || !this.matches(pending.receipt, receipt))
      throw new BrowserPackageInstallError('UPLOAD_SPOOL_INVALID_RECEIPT');
    const owned = pending.receipt;
    this.spool.assertReceipt(owned.path, owned.spoolSlot, owned.spoolToken);
    pending.detach();
    this.pending.delete(request);
    return owned;
  }
  private matches(a: UploadReceipt, b: Partial<UploadReceipt>): boolean {
    return a.path === b.path && a.spoolSlot === b.spoolSlot && a.spoolToken === b.spoolToken;
  }
  private cleanup(request: object, receipt: Partial<UploadReceipt>): void {
    const pending = this.pending.get(request);
    // Multer may call _removeFile after the connection cleanup already ran.
    if (!pending || !this.matches(pending.receipt, receipt)) return;
    this.pending.delete(request);
    pending.detach();
    this.spool.release(pending.receipt.path, pending.receipt.spoolSlot, pending.receipt.spoolToken);
  }
  _handleFile(request: object, file: IncomingUpload,
    callback: (error?: Error | null, result?: UploadReceipt) => void): void {
    const req = request as UploadRequest;
    if (req.aborted || (req.destroyed && !req.complete) || req.res?.destroyed || this.pending.has(request) || this.writing.has(request)) {
      callback(new BrowserPackageInstallError('UPLOAD_ABORTED')); return;
    }
    let claimed: ReturnType<BrowserV3UploadSpool['claim']>;
    try { claimed = this.spool.claim(); }
    catch (error) { callback(error as Error); return; }
    this.writing.add(request);
    const writer = fs.createWriteStream(claimed.location, { flags: 'wx', mode: 0o600 });
    let total = 0;
    let completed = false;
    let ended = false;
    let failed: Error | undefined;
    const fail = (error: Error) => {
      if (completed || failed) return;
      failed = error;
      file.stream.unpipe(writer);
      writer.destroy();
      // Never release the slot while the write descriptor is still open.
    };
    const abort = () => fail(new BrowserPackageInstallError('UPLOAD_ABORTED'));
    const requestClose = () => { if (!req.complete) abort(); };
    const streamEnd = () => { ended = true; };
    const streamClose = () => { if (!ended) abort(); };
    const limit = () => fail(new BrowserPackageInstallError('UPLOAD_SIZE_EXCEEDED'));
    const onData = (chunk: Buffer) => {
      total += chunk.length;
      if (total > this.spool.maxUploadBytes) limit();
    };
    const detachWrite = () => {
      req.off?.('aborted', abort); req.off?.('close', requestClose);
      req.res?.off?.('close', abort);
      file.stream.off('close', streamClose);
      file.stream.off('end', streamEnd); file.stream.off('limit', limit); file.stream.off('data', onData);
    };
    req.once?.('aborted', abort); req.once?.('close', requestClose);
    req.res?.once?.('close', abort);
    file.stream.on('error', fail); writer.on('error', fail);
    file.stream.once('end', streamEnd); file.stream.once('close', streamClose);
    file.stream.once('limit', limit); file.stream.on('data', onData);
    writer.on('close', () => {
      if (completed) return;
      completed = true;
      this.writing.delete(request);
      detachWrite();
      if (!failed && writer.writableFinished && ended) {
        try {
          const fd = fs.openSync(claimed.location,
            fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
          try {
            const info = fs.fstatSync(fd);
            if (!info.isFile() || info.nlink !== 1 || info.size !== total)
              throw new BrowserPackageInstallError('UPLOAD_SPOOL_FILE_CHANGED');
            fs.fsyncSync(fd);
          } finally { fs.closeSync(fd); }
          const directoryFd = fs.openSync(this.spool.root,
            fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
          try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
        } catch { failed = new BrowserPackageInstallError('UPLOAD_SPOOL_SYNC_FAILED'); }
      }
      if (failed || !writer.writableFinished || !ended || req.aborted || req.res?.destroyed) {
        try { this.spool.release(claimed.location, claimed.slot, claimed.token); }
        catch { this.onCleanupError(); }
        callback(failed ?? new BrowserPackageInstallError('UPLOAD_SPOOL_INCOMPLETE'));
        return;
      }
      const receipt: UploadReceipt = { path: claimed.location, spoolSlot: claimed.slot, spoolToken: claimed.token, size: total };
      // A fully written part is not necessarily a fully parsed multipart request.
      // Until the handler takes ownership, connection failure or response completion cleans it.
      const abandon = () => {
        try { this.cleanup(request, receipt); } catch { this.onCleanupError(); }
      };
      const incompleteClose = () => { if (!req.complete) abandon(); };
      const detach = () => {
        req.off?.('aborted', abandon); req.off?.('close', incompleteClose);
        req.res?.off?.('close', abandon); req.res?.off?.('finish', abandon);
      };
      this.pending.set(request, { receipt, detach });
      req.once?.('aborted', abandon); req.once?.('close', incompleteClose);
      req.res?.once?.('close', abandon); req.res?.once?.('finish', abandon);
      callback(null, receipt);
    });
    file.stream.pipe(writer);
  }

  _removeFile(request: object, file: Partial<UploadReceipt>, callback: (error?: Error | null) => void): void {
    try { this.cleanup(request, file); callback(null); }
    catch (error) { this.onCleanupError(); callback(error as Error); }
  }
}
