import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { BrowserPackageStore } from '../package-store/browser-package-store';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';
import { validateReservation } from '../package-store/browser-package-metadata';
import { BrowserPackagePaths } from '../package-store/browser-package-paths';
import { BrowserPackageSignatureVerifier } from '../package-install/browser-package-signature.service';
import { parseBrowserPackageManifest, type BrowserPackageManifest } from '../package-install/browser-package-manifest';
import { inspectNativeExecutableHeader } from './browser-native-preflight';
import { assessNativeHost, currentBrowserHost, type HostInspectionOptions } from './browser-native-preflight';
import { BrowserDependencyError, type InstalledArtifactReceipt } from './browser-dependency-contracts';

function reject(code: string): never { throw new BrowserDependencyError(code); }
function digest(raw: Buffer): string { return createHash('sha256').update(raw).digest('hex'); }
const MAX_MANIFEST = 128 * 1024;

/**
 * I2 trusts neither the package record nor its mutable disk contents on their own.
 * All listed files and the exact signed manifest are verified before returning an entrypoint.
 * No plugin code executes in the NestJS process, and this service never launches browsers.
 */
export class BrowserInstalledArtifactService {
  readonly paths: BrowserPackagePaths;
  private readonly signer: BrowserPackageSignatureVerifier;
  constructor(private readonly store: BrowserPackageStore, options: {
    root?: string;
    trustedPublishers?: Readonly<Record<string, string>>;
    hostInspection?: HostInspectionOptions;
  } = {}) {
    this.paths = new BrowserPackagePaths(options.root);
    this.signer = new BrowserPackageSignatureVerifier(options.trustedPublishers, this.paths.root);
    this.hostInspection = options.hostInspection;
  }
  private readonly hostInspection?: HostInspectionOptions;

  private readRegular(location: string, limit: number): Buffer {
    this.paths.assertNoSymlink(location);
    let fd: number;
    try { fd = fs.openSync(location, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); }
    catch { return reject('ARTIFACT_FILE_UNSAFE'); }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > limit)
        reject('ARTIFACT_FILE_UNSAFE');
      const bytes = fs.readFileSync(fd);
      if (bytes.length !== stat.size) reject('ARTIFACT_CHANGED_DURING_READ');
      return bytes;
    } finally { fs.closeSync(fd); }
  }

  /** Never allocate a browser-sized Buffer to hash a native artifact. */
  private async verifyRegularDigest(location: string, expectedSize: number, expectedSha: string): Promise<void> {
    this.paths.assertNoSymlink(location);
    const fd = await fs.promises.open(location, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const before = await fd.stat();
      if (!before.isFile() || before.nlink !== 1) reject('ARTIFACT_FILE_UNSAFE');
      if (before.size !== expectedSize) reject('ARTIFACT_HASH_MISMATCH');
      const hash = createHash('sha256');
      const bytes = Buffer.allocUnsafe(256 * 1024);
      let offset = 0;
      while (offset < expectedSize) {
        const { bytesRead } = await fd.read(bytes, 0, Math.min(bytes.length, expectedSize - offset), offset);
        if (!bytesRead) reject('ARTIFACT_CHANGED_DURING_READ');
        hash.update(bytes.subarray(0, bytesRead));
        offset += bytesRead;
      }
      const after = await fd.stat();
      if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
          after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
          hash.digest('hex') !== expectedSha) reject('ARTIFACT_HASH_MISMATCH');
    } finally { await fd.close(); }
  }

  private readHeader(location: string): Buffer {
    this.paths.assertNoSymlink(location);
    const fd = fs.openSync(location, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1) reject('ARTIFACT_FILE_UNSAFE');
      const header = Buffer.alloc(Math.min(4096, stat.size));
      const size = fs.readSync(fd, header, 0, header.length, 0);
      if (size !== header.length) reject('ARTIFACT_CHANGED_DURING_READ');
      return header;
    } finally { fs.closeSync(fd); }
  }

  private assertContentExact(root: string, manifest: BrowserPackageManifest): void {
    const expected = new Set(['manifest.json', 'manifest.sig', ...manifest.files.map(f => f.path)]);
    let count = 0;
    const walk = (dir: string): void => {
      this.paths.assertNoSymlink(dir);
      const children = fs.readdirSync(dir, { withFileTypes: true });
      if (children.length > 200) reject('ARTIFACT_UNEXPECTED_FILE');
      for (const child of children) {
        if (++count > 512 || child.isSymbolicLink()) reject('ARTIFACT_UNEXPECTED_FILE');
        const file = path.join(dir, child.name);
        const relative = path.relative(root, file).split(path.sep).join('/');
        if (child.isDirectory()) {
          if (![...expected].some(name => name.startsWith(relative + '/'))) reject('ARTIFACT_UNEXPECTED_FILE');
          walk(file);
        } else if (!child.isFile() || !expected.has(relative)) reject('ARTIFACT_UNEXPECTED_FILE');
      }
    };
    walk(root);
  }

  private async verified(reference: InstalledBrowserReference, forEnable = false): Promise<{ manifest: BrowserPackageManifest; root: string; manifestBytes: Buffer }> {
    validateReservation({ providerId: reference.providerId, version: reference.version,
      artifactSha256: reference.artifactSha256, runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' });
    if (reference.origin !== 'installed-package') reject('ARTIFACT_REFERENCE_INVALID');
    const record = await this.store.get(reference.providerId, reference.version);
    if (!record || record.reference.artifactSha256 !== reference.artifactSha256 ||
        (forEnable ? record.state !== 'disabled' || !record.manifestSha256 || !!record.failureCode :
          !['installed', 'available', 'compatible'].includes(record.state))) reject('ARTIFACT_NOT_INSTALLED');
    const root = this.paths.artifact(reference.providerId, reference.version);
    if (record.installDirectory !== root) reject('ARTIFACT_DIRECTORY_MISMATCH');
    this.paths.assertNoSymlink(root);
    const stat = fs.lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) reject('ARTIFACT_DIRECTORY_UNSAFE');
    const manifestBytes = this.readRegular(path.join(root, 'manifest.json'), MAX_MANIFEST);
    const sig = this.readRegular(path.join(root, 'manifest.sig'), 64);
    if (sig.length !== 64) reject('ARTIFACT_SIGNATURE_MISSING');
    let manifest: BrowserPackageManifest;
    try { manifest = parseBrowserPackageManifest(JSON.parse(manifestBytes.toString('utf8'))); }
    catch { return reject('ARTIFACT_MANIFEST_INVALID'); }
    if (manifest.schemaVersion === 2 && manifestBytes.length > 16 * 1024)
      reject('ARTIFACT_MANIFEST_INVALID');
    this.signer.verify(manifest.publisherId, manifestBytes, sig);
    if ((record.manifestSha256 !== undefined && record.manifestSha256 !== digest(manifestBytes)) ||
        (manifest.schemaVersion === 3 && manifest.installation?.mode === 'download' && !record.manifestSha256))
      reject('ARTIFACT_IDENTITY_CHANGED');
    if (manifest.providerId !== reference.providerId || manifest.version !== reference.version ||
        manifest.runtimeKind !== record.runtimeKind || manifest.profileKind !== record.profileKind)
      reject('ARTIFACT_IDENTITY_CHANGED');
    this.assertContentExact(root, manifest);
    for (const file of manifest.files) {
      await this.verifyRegularDigest(path.join(root, ...file.path.split('/')), file.size, file.sha256);
    }
    return { root, manifest, manifestBytes };
  }

  /** Administrative re-enable inspection only. Never grants launch authorization. */
  async inspectDisabledForEnable(reference: InstalledBrowserReference): Promise<InstalledArtifactReceipt> {
    const verified = await this.verified(reference, true);
    if (verified.manifest.schemaVersion !== 3) reject('ARTIFACT_ENABLE_REQUIRES_V3');
    return this.inspectVerified(reference, verified);
  }

  /** Explicit preparation can repair I1's non-executable 0600 mode after re-verification. */
  async prepare(reference: InstalledBrowserReference): Promise<InstalledArtifactReceipt> {
    const verified = await this.verified(reference);
    const entrypoint = path.join(verified.root, ...verified.manifest.entrypoint.split('/'));
    if (process.platform !== 'win32' && !(verified.manifest.schemaVersion === 2 && verified.manifest.runtimeKind === 'container-cdp')) {
      this.paths.assertNoSymlink(entrypoint);
      const stat = fs.lstatSync(entrypoint);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) reject('ARTIFACT_FILE_UNSAFE');
      // A signed filename alone does not authorize granting execute permission.
      const examination = assessNativeHost(verified.manifest, entrypoint,
        this.readHeader(entrypoint), this.hostInspection);
      if (examination.findings.some(item => item.severity === 'blocker' &&
          item.code !== 'EXECUTABLE_PERMISSION_DENIED')) return this.inspectVerified(reference, verified);
      // Signed V3 helpers are executable only when explicitly enumerated and native.
      // V2 retains the historical entrypoint-only executable policy.
      const executableNames = verified.manifest.schemaVersion === 3
        ? verified.manifest.executableFiles : [verified.manifest.entrypoint];
      const host = this.hostInspection?.host ?? currentBrowserHost();
      for (const filename of executableNames) {
        const location = path.join(verified.root, ...filename.split('/'));
        if (!inspectNativeExecutableHeader(this.readHeader(location), host.os, host.arch))
          reject('ARTIFACT_HELPER_ABI_MISMATCH');
      }
      for (const file of verified.manifest.files) {
        const location = path.join(verified.root, ...file.path.split('/'));
        this.paths.assertNoSymlink(location);
        fs.chmodSync(location, executableNames.includes(file.path) ? 0o500 : 0o400);
      }
      for (const signedMetadata of ['manifest.json', 'manifest.sig'])
        fs.chmodSync(path.join(verified.root, signedMetadata), 0o400);
    }
    return this.inspectVerified(reference, verified);
  }

  /** The runtime reads signed launch declarations, never a stored receipt or request. */
  async getLaunchContract(reference: InstalledBrowserReference): Promise<
    { readonly kind: 'legacy-chromium-v2' } |
    { readonly kind: 'standard-adapter-v1'; readonly proxyMode: 'none' | 'host-private-channel-v1' }
  > {
    const verified = await this.verified(reference);
    if (verified.manifest.schemaVersion === 2) return Object.freeze({ kind: 'legacy-chromium-v2' });
    return Object.freeze({ kind: 'standard-adapter-v1', proxyMode: verified.manifest.managedCdp.proxyMode });
  }

  /** Both observations are derived from the SAME signed manifest read. This is
   * local prelaunch evidence, not a permission to execute the artifact. */
  async inspectNativeV3LaunchInputs(reference: InstalledBrowserReference) {
    const pin = Object.freeze({ ...reference });
    const verified = await this.verified(pin);
    if (verified.manifest.schemaVersion !== 3) reject('V3_LAUNCH_CONTRACT_REQUIRED');
    const manifest = verified.manifest;
    return Object.freeze({ receipt: this.inspectVerified(pin, verified),
      profileKind: manifest.profileKind,
      launchContract: Object.freeze({ kind: 'standard-adapter-v1' as const,
        proxyMode: manifest.managedCdp.proxyMode }) });
  }

  async inspect(reference: InstalledBrowserReference): Promise<InstalledArtifactReceipt> {
    return this.inspectVerified(reference, await this.verified(reference));
  }

  private inspectVerified(reference: InstalledBrowserReference, verified: {
    manifest: BrowserPackageManifest; root: string; manifestBytes: Buffer;
  }): InstalledArtifactReceipt {
    const { manifest, root, manifestBytes } = verified;
    const entrypoint = path.join(root, ...manifest.entrypoint.split('/'));
    const entryHash = manifest.files.find(file => file.path === manifest.entrypoint)!.sha256;
    const host = this.hostInspection?.host ?? currentBrowserHost();
    const findings = manifest.schemaVersion === 2 && manifest.runtimeKind === 'container-cdp'
      ? [{ code: 'CONTAINER_RUNTIME_NOT_CONFIGURED' as const, severity: 'blocker' as const,
        remedy: 'I3 must deploy a digest-pinned OCI runtime with private networking and verified ownership.' },
        ...(!manifest.ociImage ? [{ code: 'OCI_IMAGE_NOT_PINNED' as const, severity: 'blocker' as const,
          remedy: 'Provide a signed OCI image reference pinned by SHA-256.' }] : [])]
      : assessNativeHost(manifest, entrypoint, this.readHeader(entrypoint), this.hostInspection).findings;
    if (manifest.schemaVersion === 3) {
      for (const filename of manifest.executableFiles) {
        const helper = path.join(root, ...filename.split('/'));
        if (!inspectNativeExecutableHeader(this.readHeader(helper), host.os, host.arch))
          findings.push({ code: 'SIGNED_HELPER_ARCH_MISMATCH' as const, severity: 'blocker' as const,
            remedy: 'Every declared executable must be a native file built for this host.' });
        if (host.os !== 'win32' && (fs.statSync(helper).mode & 0o111) === 0)
          findings.push({ code: 'SIGNED_HELPER_PERMISSION_DENIED' as const, severity: 'blocker' as const,
            remedy: 'Prepare signed executable helpers before verification or activation.' });
      }
    }
    return Object.freeze({
      schemaVersion: 1 as const, manifestSchemaVersion: manifest.schemaVersion, reference, manifestSha256: digest(manifestBytes),
      runtimeKind: manifest.runtimeKind, host, entrypointSha256: entryHash,
      testedAt: new Date().toISOString(), runnableOnHost: !findings.some(x => x.severity === 'blocker'),
      findings: Object.freeze(findings),
      entrypointPath: !(manifest.schemaVersion === 2 && manifest.runtimeKind === 'container-cdp') ? entrypoint : null,
      ociImage: manifest.schemaVersion === 2 && manifest.runtimeKind === 'container-cdp' ? manifest.ociImage ?? null : null,
    });
  }
}

/** Persist status evidence separately from signed read-only package bytes. Never trust a stored path for execution. */
export class BrowserDependencyReceiptRepository {
  constructor(private readonly paths: BrowserPackagePaths) {}
  private receiptFile(ref: InstalledBrowserReference): string {
    validateReservation({ providerId: ref.providerId, version: ref.version,
      artifactSha256: ref.artifactSha256, runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' });
    return path.join(this.paths.root, 'dependency-receipts', ref.providerId, `${ref.version}.json`);
  }
  /** Historical observation only. Never use this stored receipt to authorize a browser launch. */
  read(reference: InstalledBrowserReference): InstalledArtifactReceipt | null {
    const file = this.receiptFile(reference);
    this.paths.assertNoSymlink(file);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size < 100 || stat.size > 12 * 1024)
      reject('RECEIPT_CORRUPT');
    let raw: unknown;
    try {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try { raw = JSON.parse(fs.readFileSync(fd, 'utf8')); }
      finally { fs.closeSync(fd); }
    } catch { return reject('RECEIPT_CORRUPT'); }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) reject('RECEIPT_CORRUPT');
    const report = raw as Record<string, unknown>;
    if (Object.keys(report).some(key => !['schemaVersion', 'reference', 'manifestSha256', 'runtimeKind',
      'host', 'entrypointSha256', 'testedAt', 'runnableOnHost', 'findings', 'entrypointPath', 'ociImage', 'manifestSchemaVersion'].includes(key)) ||
        (report.manifestSchemaVersion !== undefined && report.manifestSchemaVersion !== 2 && report.manifestSchemaVersion !== 3) ||
        report.schemaVersion !== 1 || report.entrypointPath !== null ||
        typeof report.manifestSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(report.manifestSha256) ||
        typeof report.entrypointSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(report.entrypointSha256) ||
        typeof report.testedAt !== 'string' || !Number.isFinite(Date.parse(report.testedAt)) ||
        typeof report.runnableOnHost !== 'boolean' || !Array.isArray(report.findings) || report.findings.length > 64 ||
        (report.ociImage !== null && typeof report.ociImage !== 'string')) reject('RECEIPT_CORRUPT');
    const ref = report.reference as Record<string, unknown> | undefined;
    if (!ref || ref.origin !== 'installed-package' || ref.providerId !== reference.providerId ||
        ref.version !== reference.version || ref.artifactSha256 !== reference.artifactSha256)
      reject('RECEIPT_REFERENCE_MISMATCH');
    const host = report.host as Record<string, unknown> | undefined;
    if (!host || !['linux', 'win32', 'darwin'].includes(String(host.os)) ||
        !['x64', 'arm64', 'arm', 'ia32'].includes(String(host.arch)) ||
        !['gnu', 'musl', 'msvc', 'darwin', 'unknown'].includes(String(host.abi))) reject('RECEIPT_CORRUPT');
    for (const item of report.findings as unknown[]) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) reject('RECEIPT_CORRUPT');
      const issue = item as Record<string, unknown>;
      if (typeof issue.code !== 'string' || !/^[A-Z][A-Z0-9_]{2,63}$/.test(issue.code) ||
          !['blocker', 'warning'].includes(String(issue.severity)) ||
          typeof issue.remedy !== 'string' || issue.remedy.length > 240)
        reject('RECEIPT_CORRUPT');
    }
    return report as unknown as InstalledArtifactReceipt;
  }

  write(receipt: InstalledArtifactReceipt): void {
    const target = this.receiptFile(receipt.reference);
    this.paths.ensurePrivateDirectory(path.dirname(target));
    this.paths.assertNoSymlink(target);
    const { entrypointPath: _notPersisted, ...safe } = receipt;
    const bytes = Buffer.from(JSON.stringify({ ...safe, entrypointPath: null }) + '\n');
    if (bytes.length > 12 * 1024) reject('RECEIPT_TOO_LARGE');
    const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
    try {
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temporary, target);
      try { const d = fs.openSync(path.dirname(target), 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } }
      catch { /* Windows may reject directory fsync. */ }
    } finally {
      try { fs.unlinkSync(temporary); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
}
