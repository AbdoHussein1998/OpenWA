import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { BrowserPackagePaths } from '../package-store/browser-package-paths';
import { assertPackageIdentity, assertSha256, type BrowserPackageRecord } from '../package-store/browser-package-metadata';
import { ALL_BROWSER_CHECKS, hashBrowserCompatibilityReport,
  type BrowserTrustedCompatibilityReport, type BrowserTrustedCompatibilityReportReader } from './browser-compatibility-policy';

const MAX_REPORT_BYTES = 16 * 1024;
const SAFE_LABEL = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const SAFE_VERSION = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/;
const SAFE_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;

export class BrowserTrustedReportError extends Error {
  constructor(readonly code: 'REPORT_UNSAFE' | 'REPORT_CORRUPT' | 'REPORT_AUTH_FAILED' | 'REPORT_INVALID') {
    super(`Browser trusted report rejected (${code})`);
    this.name = 'BrowserTrustedReportError';
  }
}

interface SignedReportFile {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly runtimeFingerprint: string;
  readonly report: BrowserTrustedCompatibilityReport;
  readonly hmacSha256: string;
}

function fail(code: BrowserTrustedReportError['code']): never { throw new BrowserTrustedReportError(code); }
function strictObject(value: unknown, keys: readonly string[], required: readonly string[] = keys): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail('REPORT_CORRUPT');
  const obj = value as Record<string, unknown>;
  if (Object.keys(obj).some(key => !keys.includes(key)) || required.some(key => !(key in obj)))
    return fail('REPORT_CORRUPT');
  return obj;
}

/** Report fields are intentionally bounded and contain no free-form diagnostic messages or URLs. */
function parseTrustedReport(raw: unknown): BrowserTrustedCompatibilityReport {
  const obj = strictObject(raw, ['result', 'runtimeKind', 'profileKind', 'artifactSha256', 'runtimeFingerprint'],
    ['result', 'runtimeKind', 'profileKind', 'artifactSha256', 'runtimeFingerprint']);
  const result = strictObject(obj.result, ['reference', 'verifierVersion', 'checkedAt', 'whatsappWebJsVersion', 'checks', 'readiness']);
  const reference = strictObject(result.reference, ['providerId', 'version', 'origin', 'artifactSha256']);
  try { assertPackageIdentity(reference.providerId as string, reference.version as string); assertSha256(reference.artifactSha256 as string); assertSha256(obj.artifactSha256 as string); }
  catch { return fail('REPORT_CORRUPT'); }
  if (reference.origin !== 'installed-package' || !['chromium-direct', 'managed-cdp', 'container-cdp'].includes(obj.runtimeKind as string) ||
      !['ephemeral', 'isolated-volume', 'chromium-user-data-dir'].includes(obj.profileKind as string) ||
      typeof obj.runtimeFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(obj.runtimeFingerprint) ||
      typeof result.verifierVersion !== 'string' || !SAFE_LABEL.test(result.verifierVersion) ||
      typeof result.whatsappWebJsVersion !== 'string' || !SAFE_VERSION.test(result.whatsappWebJsVersion) ||
      typeof result.checkedAt !== 'string' || result.checkedAt.length > 40 ||
      !Number.isFinite(Date.parse(result.checkedAt)) ||
      !['not-tested', 'blocked', 'candidate', 'verified'].includes(result.readiness as string) ||
      !Array.isArray(result.checks) || result.checks.length > ALL_BROWSER_CHECKS.length)
    return fail('REPORT_CORRUPT');
  const ids = new Set<string>();
  for (const rawCheck of result.checks) {
    const check = strictObject(rawCheck, ['id', 'status', 'reasonCode'], ['id', 'status']);
    if (typeof check.id !== 'string' || !ALL_BROWSER_CHECKS.includes(check.id as (typeof ALL_BROWSER_CHECKS)[number]) ||
        ids.has(check.id) || !['not-tested', 'passed', 'failed', 'unsupported'].includes(check.status as string) ||
        (check.reasonCode !== undefined && (typeof check.reasonCode !== 'string' || !SAFE_CODE.test(check.reasonCode))))
      return fail('REPORT_CORRUPT');
    ids.add(check.id);
  }
  return obj as unknown as BrowserTrustedCompatibilityReport;
}

/**
 * Local private, HMAC-authenticated reports. The secret MUST be provisioned
 * independently of browser package storage; an attacker editing installed
 * plugin files or metadata cannot mint verifier provenance.
 *
 * Single-host storage only: distributed deployments require a shared trusted
 * store and key management; not a local-file bypass of the P6 cluster lock.
 */
export class BrowserTrustedCompatibilityReportStore implements BrowserTrustedCompatibilityReportReader {
  private readonly paths: BrowserPackagePaths;
  private readonly key: Buffer;
  constructor(options: { root?: string; hmacKey: Buffer; runtimeFingerprint: string; clusterMode?: boolean }) {
    if (options.clusterMode) throw new BrowserTrustedReportError('REPORT_UNSAFE');
    if (!Buffer.isBuffer(options.hmacKey) || options.hmacKey.byteLength < 32 || options.hmacKey.byteLength > 256 ||
        !/^[0-9a-f]{64}$/.test(options.runtimeFingerprint)) throw new BrowserTrustedReportError('REPORT_INVALID');
    this.paths = new BrowserPackagePaths(options.root);
    this.key = Buffer.from(options.hmacKey);
    this.runtimeFingerprint = options.runtimeFingerprint;
  }
  readonly runtimeFingerprint: string;

  private location(record: BrowserPackageRecord, reportSha256: string): string {
    assertSha256(reportSha256);
    return path.join(this.paths.root, 'trusted-compatibility', record.reference.providerId, record.reference.version, `${reportSha256}.json`);
  }
  private signature(runId: string, runtimeFingerprint: string, report: BrowserTrustedCompatibilityReport): string {
    return createHmac('sha256', this.key).update(JSON.stringify({ schemaVersion: 1, runId, runtimeFingerprint, report })).digest('hex');
  }

  /** Called only by the internal verification coordinator, NEVER from an upload/HTTP route. */
  async writeVerifiedReport(record: BrowserPackageRecord, report: BrowserTrustedCompatibilityReport, runId: string): Promise<string> {
    const clean = parseTrustedReport(report);
    if (!SAFE_LABEL.test(runId) || clean.runtimeFingerprint !== this.runtimeFingerprint ||
        clean.result.reference.providerId !== record.reference.providerId ||
        clean.result.reference.version !== record.reference.version ||
        clean.result.reference.artifactSha256 !== record.reference.artifactSha256 ||
        clean.artifactSha256 !== record.reference.artifactSha256 ||
        clean.runtimeKind !== record.runtimeKind || clean.profileKind !== record.profileKind ||
        !record.installDirectory) return fail('REPORT_INVALID');
    const reportHash = hashBrowserCompatibilityReport(clean);
    const location = this.location(record, reportHash);
    const parent = path.dirname(location);
    this.paths.ensurePrivateDirectory(parent);
    const payload: SignedReportFile = {
      schemaVersion: 1, runId, runtimeFingerprint: this.runtimeFingerprint,
      report: clean, hmacSha256: this.signature(runId, this.runtimeFingerprint, clean),
    };
    const bytes = Buffer.from(JSON.stringify(payload) + '\n');
    if (bytes.length > MAX_REPORT_BYTES) return fail('REPORT_INVALID');
    const temp = path.join(parent, `.${record.reference.version}.${randomUUID()}.tmp`);
    let fd: number | undefined;
    try {
      fd = fs.openSync(temp, 'wx', 0o600);
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
      fs.closeSync(fd); fd = undefined;
      this.paths.assertNoSymlink(location);
      try { fs.linkSync(temp, location); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        // Identical reports may be produced within the same timestamp tick.
        // Never overwrite an already attested report or trust a conflicting file.
        const previous = await this.readVerifiedReport({ ...record, compatibility: {
          verifierVersion: clean.result.verifierVersion,
          checkedAt: clean.result.checkedAt, reportSha256: reportHash,
        } });
        if (!previous || JSON.stringify(previous) !== JSON.stringify(clean)) fail('REPORT_AUTH_FAILED');
      }
      try { const parentFd = fs.openSync(parent, 'r'); try { fs.fsyncSync(parentFd); } finally { fs.closeSync(parentFd); } } catch { /* Windows */ }
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      try { fs.unlinkSync(temp); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
    }
    return reportHash;
  }

  async readVerifiedReport(record: BrowserPackageRecord): Promise<BrowserTrustedCompatibilityReport | null> {
    if (!record.compatibility) return null;
    const location = this.location(record, record.compatibility.reportSha256);
    this.paths.assertNoSymlink(location);
    let fd: number;
    try { fd = fs.openSync(location, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      return fail('REPORT_UNSAFE');
    }
    let raw: Buffer;
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size <= 0 || stat.size > MAX_REPORT_BYTES)
        return fail('REPORT_UNSAFE');
      raw = fs.readFileSync(fd);
      if (raw.length !== stat.size) return fail('REPORT_UNSAFE');
    } finally { fs.closeSync(fd); }
    let decoded: unknown;
    try { decoded = JSON.parse(raw.toString('utf8')); }
    catch { return fail('REPORT_CORRUPT'); }
    const file = strictObject(decoded, ['schemaVersion', 'runId', 'runtimeFingerprint', 'report', 'hmacSha256']);
    if (file.schemaVersion !== 1 || typeof file.runId !== 'string' || !SAFE_LABEL.test(file.runId) ||
        typeof file.runtimeFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(file.runtimeFingerprint) ||
        typeof file.hmacSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(file.hmacSha256))
      return fail('REPORT_CORRUPT');
    const report = parseTrustedReport(file.report);
    const expected = this.signature(file.runId, file.runtimeFingerprint, report);
    if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(file.hmacSha256, 'hex')))
      return fail('REPORT_AUTH_FAILED');
    if (file.runtimeFingerprint !== this.runtimeFingerprint || report.runtimeFingerprint !== this.runtimeFingerprint)
      return null; // dependency/application build changed: recertification required
    if (report.result.reference.providerId !== record.reference.providerId ||
        report.result.reference.version !== record.reference.version ||
        report.artifactSha256 !== record.reference.artifactSha256 ||
        report.result.reference.artifactSha256 !== record.reference.artifactSha256 ||
        report.runtimeKind !== record.runtimeKind || report.profileKind !== record.profileKind)
      return fail('REPORT_AUTH_FAILED');
    if (record.compatibility && hashBrowserCompatibilityReport(report) !== record.compatibility.reportSha256)
      return fail('REPORT_AUTH_FAILED');
    return report;
  }
}
