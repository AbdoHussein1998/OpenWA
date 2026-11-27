import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { createInflateRaw } from 'node:zlib';
import { BrowserPackageInstallError, assertSafeBundlePath } from './browser-package-v2.schema';
import { parseEmbeddedPublisher } from './browser-package-signature.service';
import { bundledBrowserFiles, type BrowserPayloadFile } from './browser-installation-source';
import type { BrowserPackageV3Manifest } from './browser-package-v3.schema';
import { V3_MAX_COMPRESSED_BYTES, V3_MAX_ENTRY_BYTES, V3_MAX_EXTRACTED_BYTES, V3_MAX_FILES } from './browser-package-v3.schema';

function bad(code: string): never { throw new BrowserPackageInstallError(code); }
function cancelled(signal?: AbortSignal): void { if (signal?.aborted) bad('JOB_CANCELLED'); }
interface Entry { readonly name: string; readonly method: number; readonly compressed: number;
  readonly size: number; readonly start: number; readonly end: number; }

/**
 * On-disk, bounded-memory ZIP parser. Rejects ZIP64, encryption, symlinks, file
 * overlaps, duplicate/case-colliding names, local header changes, data descriptors,
 * foreign metadata and undeclared payload. Entries are SHA256 checked as streamed.
 * No entry is ever executed or extracted outside the host-owned private staging root.
 */
export class BrowserFileBundle {
  private readonly entries = new Map<string, Entry>();
  private constructor(readonly filename: string, private readonly identity: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number },
    private readonly artifact: boolean) {}

  static async open(filename: string, options: { inspectManifestOnly?: boolean } = {}): Promise<BrowserFileBundle> {
    return this.openZip(filename, options.inspectManifestOnly ? 1 : 2, false);
  }

  /** Remote archives contain only files relative to their signed destination. */
  static async openArtifact(filename: string): Promise<BrowserFileBundle> {
    return this.openZip(filename, 1, true);
  }

  private static async openZip(filename: string, minimum: number, artifact: boolean): Promise<BrowserFileBundle> {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(filename); }
    catch { return bad('BUNDLE_FILE_UNSAFE'); }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
        stat.size < 22 || stat.size > V3_MAX_COMPRESSED_BYTES) bad('BUNDLE_FILE_UNSAFE');
    const bundle = new BrowserFileBundle(filename, { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs }, artifact);
    await bundle.parse(minimum);
    return bundle;
  }

  private unchanged(): void {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(this.filename); }
    catch { return bad('BUNDLE_FILE_CHANGED'); }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
        stat.dev !== this.identity.dev || stat.ino !== this.identity.ino || stat.size !== this.identity.size ||
        stat.mtimeMs !== this.identity.mtimeMs || stat.ctimeMs !== this.identity.ctimeMs)
      bad('BUNDLE_FILE_CHANGED');
  }

  private async openIdentity(): Promise<fs.promises.FileHandle> {
    this.unchanged();
    const fd = await fs.promises.open(this.filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) |
      (fs.constants.O_NONBLOCK ?? 0));
    try {
      const st = await fd.stat();
      if (!st.isFile() || st.nlink !== 1 || st.dev !== this.identity.dev || st.ino !== this.identity.ino ||
          st.size !== this.identity.size || st.mtimeMs !== this.identity.mtimeMs || st.ctimeMs !== this.identity.ctimeMs)
        bad('BUNDLE_FILE_CHANGED');
      return fd;
    } catch (error) { await fd.close(); throw error; }
  }

  private async parse(minimum: number): Promise<void> {
    const fd = await this.openIdentity();
    const read = async (offset: number, size: number): Promise<Buffer> => {
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size < 0 ||
          offset + size > this.identity.size) bad('ZIP_ENTRY_INVALID');
      const data = Buffer.alloc(size);
      let used = 0;
      while (used < size) {
        const { bytesRead } = await fd.read(data, used, size - used, offset + used);
        if (!bytesRead) bad('BUNDLE_FILE_CHANGED');
        used += bytesRead;
      }
      return data;
    };
    try {
      const tailSize = Math.min(65557, this.identity.size);
      const tail = await read(this.identity.size - tailSize, tailSize);
      let end = -1;
      for (let i = tail.length - 22; i >= 0; i--) {
        if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
          end = this.identity.size - tailSize + i; break;
        }
      }
      if (end < 0) bad('ZIP_CENTRAL_DIRECTORY_INVALID');
      const eocd = await read(end, 22);
      const count = eocd.readUInt16LE(10), len = eocd.readUInt32LE(12), start = eocd.readUInt32LE(16);
      if (eocd.readUInt16LE(4) !== 0 || eocd.readUInt16LE(6) !== 0 ||
          eocd.readUInt16LE(8) !== count || count < minimum || count > V3_MAX_FILES + (this.artifact ? 0 : 3) ||
          count === 0xffff || len === 0xffffffff || start === 0xffffffff ||
          len === 0 || start >= end || start + len !== end) bad('ZIP_CENTRAL_DIRECTORY_INVALID');
      let at = start, total = 0;
      const lower = new Set<string>();
      const occupied: Array<[number, number]> = [];
      for (let i = 0; i < count; i++) {
        const header = await read(at, 46);
        if (header.readUInt32LE(0) !== 0x02014b50) bad('ZIP_ENTRY_INVALID');
        const madeBy = header.readUInt16LE(4), flags = header.readUInt16LE(8), method = header.readUInt16LE(10);
        const compressed = header.readUInt32LE(20), size = header.readUInt32LE(24);
        const nameLen = header.readUInt16LE(28), extra = header.readUInt16LE(30), comment = header.readUInt16LE(32);
        const local = header.readUInt32LE(42);
        const next = at + 46 + nameLen + extra + comment;
        if (next > end || nameLen < 1 || nameLen > 180 || extra > 4096 || comment > 4096 ||
            size === 0xffffffff || compressed === 0xffffffff || local === 0xffffffff ||
            header.readUInt16LE(34) !== 0 || (flags & ~0x800) !== 0 || ![0, 8].includes(method) ||
            compressed > V3_MAX_COMPRESSED_BYTES || size > V3_MAX_ENTRY_BYTES ||
            size > compressed * 100 + 1024 || total + size > V3_MAX_EXTRACTED_BYTES ||
            (this.artifact && (extra !== 0 || comment !== 0 || (header.readUInt32LE(38) & 0x10) !== 0 ||
              ![0, 0x8000].includes((header.readUInt32LE(38) >>> 16) & 0xf000))) ||
            (madeBy >>> 8 === 3 && ![0, 0x8000].includes((header.readUInt32LE(38) >>> 16) & 0xf000)))
          bad('ZIP_ENTRY_UNSAFE');
        const nameBytes = await read(at + 46, nameLen);
        const name = nameBytes.toString('utf8');
        if (!Buffer.from(name, 'utf8').equals(nameBytes)) bad('ZIP_FILENAME_ENCODING');
        assertSafeBundlePath(name);
        if (lower.has(name.toLowerCase())) bad('ZIP_DUPLICATE_ENTRY');
        lower.add(name.toLowerCase());
        if (local >= start || local + 30 > start) bad('ZIP_LOCAL_HEADER_INVALID');
        const localHeader = await read(local, 30);
        if (localHeader.readUInt32LE(0) !== 0x04034b50 || localHeader.readUInt16LE(6) !== flags ||
            localHeader.readUInt16LE(8) !== method || localHeader.readUInt32LE(18) !== compressed ||
            localHeader.readUInt32LE(22) !== size || localHeader.readUInt16LE(26) !== nameLen ||
            localHeader.readUInt16LE(28) > 4096 || (this.artifact && localHeader.readUInt16LE(28) !== 0)) bad('ZIP_LOCAL_HEADER_INVALID');
        const localName = await read(local + 30, nameLen);
        if (!nameBytes.equals(localName)) bad('ZIP_LOCAL_HEADER_INVALID');
        const dataStart = local + 30 + nameLen + localHeader.readUInt16LE(28);
        const dataEnd = dataStart + compressed;
        if (dataEnd > start || dataEnd < dataStart ||
            occupied.some(([s, e]) => local < e && dataEnd > s)) bad('ZIP_OVERLAPPING_ENTRY');
        occupied.push([local, dataEnd]);
        this.entries.set(name, { name, method, compressed, size, start: dataStart, end: dataEnd });
        total += size; at = next;
      }
      if (at !== end) bad('ZIP_TRAILING_METADATA');
      this.unchanged();
    } finally { await fd.close(); }
  }

  /** Read only small signed manifest/signature bytes into memory. */
  async metadata(name: 'manifest.json' | 'manifest.sig' | 'publisher.json', maxBytes: number): Promise<Buffer> {
    if (this.artifact) bad('BUNDLE_MODE_INVALID');
    const entry = this.entries.get(name);
    if (!entry || entry.size < 1 || entry.size > maxBytes || entry.compressed > maxBytes * 2 + 128) bad('BUNDLE_MANIFEST_MISSING');
    const chunks: Buffer[] = [];
    await this.transfer(entry, async chunk => { chunks.push(Buffer.from(chunk)); });
    return Buffer.concat(chunks);
  }

  async embeddedPublisher(publisherId: string) {
    if (!this.entries.has('publisher.json')) return undefined;
    return parseEmbeddedPublisher(await this.metadata('publisher.json', 4096), publisherId);
  }

  async digestSha256(signal?: AbortSignal): Promise<string> {
    cancelled(signal);
    this.unchanged();
    const hash = createHash('sha256');
    const fd = await this.openIdentity();
    try {
      for await (const chunk of fd.createReadStream({ highWaterMark: 256 * 1024, autoClose: false })) {
        cancelled(signal); hash.update(chunk);
      }
    } finally { await fd.close(); }
    cancelled(signal);
    this.unchanged();
    return hash.digest('hex');
  }

  private async transfer(entry: Entry, write: (chunk: Buffer) => Promise<void>, signal?: AbortSignal): Promise<{ bytes: number; digest: string }> {
    this.unchanged();
    cancelled(signal);
    // Empty stored entries are deliberately unsupported, just as with the V2 manifest.
    if (!entry.compressed) bad('ZIP_ENTRY_UNSAFE');
    const hash = createHash('sha256');
    let total = 0;
    const fd = await this.openIdentity();
    const input = fd.createReadStream({
      start: entry.start, end: entry.end - 1, highWaterMark: 128 * 1024, autoClose: false,
    });
    const decoded = entry.method === 8 ? input.pipe(createInflateRaw()) : input;
    if (decoded !== input) input.on('error', error => decoded.destroy(error));
    try {
      for await (const block of decoded) {
        cancelled(signal);
        const chunk = block as Buffer;
        total += chunk.length;
        if (total > entry.size || total > V3_MAX_ENTRY_BYTES) bad('ZIP_SIZE_MISMATCH');
        hash.update(chunk);
        await write(chunk);
      }
    } catch (error) {
      input.destroy(); decoded.destroy();
      if (error instanceof BrowserPackageInstallError) throw error;
      bad('ZIP_DECOMPRESSION_FAILED');
    } finally { await fd.close(); }
    cancelled(signal);
    if (total !== entry.size) bad('ZIP_SIZE_MISMATCH');
    this.unchanged();
    return { bytes: total, digest: hash.digest('hex') };
  }

  private exact(files: readonly BrowserPayloadFile[], metadata: boolean): void {
    if (metadata === this.artifact) bad('BUNDLE_MODE_INVALID');
    const allowed = new Set([...(metadata ? ['manifest.json', 'manifest.sig', ...(this.entries.has('publisher.json') ? ['publisher.json'] : [])] : []), ...files.map(f => f.path)]);
    if (this.entries.size !== allowed.size || [...this.entries.keys()].some(k => !allowed.has(k)))
      bad('BUNDLE_UNDECLARED_ENTRY');
    for (const file of files) {
      if (this.entries.get(file.path)?.size !== file.size) bad('ARTIFACT_HASH_MISMATCH');
    }
  }

  /** Legacy all-in-one API remains fail-closed for download descriptors. */
  async verifyManifestFiles(manifest: BrowserPackageV3Manifest): Promise<void> {
    if (manifest.installation?.mode === 'download') bad('DOWNLOAD_INSTALL_NOT_IMPLEMENTED');
    await this.verifyBundledFiles(manifest);
  }

  async verifyBundledFiles(manifest: BrowserPackageV3Manifest, signal?: AbortSignal): Promise<void> {
    const files = bundledBrowserFiles(manifest);
    this.exact(files, true);
    await this.embeddedPublisher(manifest.publisherId);
    for (const file of files) {
      const checked = await this.transfer(this.entries.get(file.path)!, async () => undefined, signal);
      if (checked.digest !== file.sha256) bad('ARTIFACT_HASH_MISMATCH');
    }
  }

  /** The caller owns a private, exclusive staging directory. */
  private async writeFiles(files: readonly BrowserPayloadFile[], root: string, signal?: AbortSignal): Promise<void> {
    for (const file of files) {
      cancelled(signal);
      assertSafeBundlePath(file.path);
      const dest = path.join(root, ...file.path.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      const fd = await fs.promises.open(dest,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
          (fs.constants.O_NOFOLLOW ?? 0), 0o600);
      try {
        const checked = await this.transfer(this.entries.get(file.path)!, async chunk => {
          let at = 0;
          while (at < chunk.length) {
            cancelled(signal);
            const { bytesWritten } = await fd.write(chunk, at, chunk.length - at);
            if (!bytesWritten) bad('ARTIFACT_WRITE_FAILED');
            at += bytesWritten;
          }
        }, signal);
        if (checked.digest !== file.sha256) bad('ARTIFACT_HASH_MISMATCH');
        await fd.sync();
      } finally { await fd.close(); }
    }
  }

  /** Existing bundled path remains unchanged in semantics. */
  async writeVerifiedFiles(manifest: BrowserPackageV3Manifest, root: string): Promise<void> {
    if (manifest.installation?.mode === 'download') bad('DOWNLOAD_INSTALL_NOT_IMPLEMENTED');
    await this.writeBundledFiles(manifest, root);
  }

  async writeBundledFiles(manifest: BrowserPackageV3Manifest, root: string, signal?: AbortSignal): Promise<void> {
    const files = bundledBrowserFiles(manifest);
    this.exact(files, true);
    await this.embeddedPublisher(manifest.publisherId);
    await this.writeFiles(files, root, signal);
    for (const name of ['manifest.json', 'manifest.sig'] as const) {
      cancelled(signal);
      const bytes = await this.metadata(name, name === 'manifest.json' ? 128 * 1024 : 64);
      const fd = fs.openSync(path.join(root, name), 'wx', 0o600);
      try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    try { const fd = fs.openSync(root, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
    catch { /* Windows may not support directory fsync */ }
  }

  /** Paths are relative to an exclusive, signed artifact destination. */
  async writeArtifactFiles(files: readonly BrowserPayloadFile[], root: string, signal?: AbortSignal): Promise<void> {
    this.exact(files, false);
    await this.writeFiles(files, root, signal);
  }
}
