import * as https from 'node:https';
import * as dns from 'node:dns/promises';
import type { IncomingMessage } from 'node:http';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { V3_MAX_COMPRESSED_BYTES } from './browser-package-v3.schema';
import type { BrowserPackageReservation } from '../package-store/browser-package-metadata';
import { assertSha256, validateReservation } from '../package-store/browser-package-metadata';
import { BrowserPackageInstallError } from './browser-package-v2.schema';
import { BrowserDownloadPolicy, isPublicDownloadIpv4, parseArtifactDownloadUrl } from './browser-download-policy';
import type { BrowserArtifactDownloadOptions, BrowserArtifactDownloadRequest } from './browser-artifact-download.types';

export interface BrowserApprovedCatalogRelease {
  readonly id: string;
  readonly url: string;
  readonly package: BrowserPackageReservation;
  /** Historical entries without schema 3 are retained for deterministic rejection. */
  readonly schemaVersion?: 2 | 3;
}
interface Transfer extends BrowserArtifactDownloadOptions {
  readonly url: string;
  readonly expectedSha256: string;
  readonly expectedSize?: number;
  readonly targetFile: string;
  readonly catalog: boolean;
}
interface TransferLimits {
  readonly totalMs: number; readonly connectMs: number; readonly idleMs: number;
  readonly attempts: number; readonly retryDelayMs: number; readonly redirects: number;
}
const transient = new Set(['EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT',
  'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH', 'ERR_STREAM_PREMATURE_CLOSE']);
class RetryableDownloadError extends BrowserPackageInstallError {}
function fail(code: string): never { throw new BrowserPackageInstallError(code); }
function stopped(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason;
}
/** Race DNS (which is not natively abortable) without leaving rejection handlers detached. */
async function abortable<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}
function networkFailure(error: unknown, signal: AbortSignal, fallback: string): never {
  stopped(signal);
  if (error instanceof BrowserPackageInstallError) throw error;
  if (transient.has((error as NodeJS.ErrnoException)?.code ?? '')) throw new RetryableDownloadError(fallback);
  fail(fallback);
}
function catalogUrl(input: string): URL {
  try { return parseArtifactDownloadUrl(input); }
  catch (error) {
    fail((error as BrowserPackageInstallError).code === 'DOWNLOAD_URL_INVALID' ? 'CATALOG_URL_INVALID' : 'CATALOG_URL_UNSAFE');
  }
}

/** Shared bounded streaming downloader. No extraction, shell commands or runtime launch. */
export class BrowserArtifactFetcher {
  private readonly catalog = new Map<string, BrowserApprovedCatalogRelease>();
  private readonly policy: BrowserDownloadPolicy;
  protected readonly limits: TransferLimits = {
    totalMs: 10 * 60_000, connectMs: 60_000, idleMs: 60_000, attempts: 3, retryDelayMs: 500, redirects: 3,
  };
  constructor(catalog?: readonly BrowserApprovedCatalogRelease[], approvedOrigins?: readonly string[]) {
    this.policy = new BrowserDownloadPolicy(approvedOrigins);
    let entries = catalog;
    if (!entries) {
      try { entries = JSON.parse(process.env.BROWSER_PLUGIN_APPROVED_CATALOG ?? '[]') as BrowserApprovedCatalogRelease[]; }
      catch { fail('CATALOG_CONFIGURATION_INVALID'); }
    }
    if (!Array.isArray(entries) || entries.length > 64) fail('CATALOG_CONFIGURATION_INVALID');
    for (const item of entries) {
      if (!item || !/^[a-z][a-z0-9-]{2,63}$/.test(item.id) || this.catalog.has(item.id)) fail('CATALOG_CONFIGURATION_INVALID');
      catalogUrl(item.url);
      if (item.schemaVersion !== undefined && ![2, 3].includes(item.schemaVersion)) fail('CATALOG_CONFIGURATION_INVALID');
      try { validateReservation(item.package); } catch { fail('CATALOG_CONFIGURATION_INVALID'); }
      this.catalog.set(item.id, Object.freeze({ ...item, package: Object.freeze({ ...item.package }) }));
    }
  }
  /** Only expose approved V3 release identity, never distribution URLs. */
  list() {
    return [...this.catalog.values()].filter(entry => entry.schemaVersion === 3)
      .map(entry => ({ catalogId: entry.id, package: entry.package }));
  }
  get(id: string): BrowserApprovedCatalogRelease {
    const entry = this.catalog.get(id);
    if (!entry) fail('CATALOG_ENTRY_NOT_APPROVED');
    return entry;
  }

  /** Existing catalog API remains source-compatible; catalog entries themselves authorize their exact URL. */
  async fetchToFile(id: string, expectedSha256: string, targetFile: string, options: BrowserArtifactDownloadOptions = {}): Promise<void> {
    const item = this.get(id);
    if (item.schemaVersion !== 3 || item.package.artifactSha256 !== expectedSha256) fail('CATALOG_RELEASE_CHANGED');
    try { await this.transfer({ ...options, url: item.url, expectedSha256, targetFile, catalog: true }); }
    catch (error) {
      if (!(error instanceof BrowserPackageInstallError)) throw error;
      const mapping: Record<string, string> = {
        DOWNLOAD_DNS_FAILED: 'CATALOG_DNS_FAILED', DOWNLOAD_DNS_UNSAFE: 'CATALOG_DNS_UNSAFE',
        DOWNLOAD_HTTP_REJECTED: 'CATALOG_HTTP_REJECTED', DOWNLOAD_SIZE_EXCEEDED: 'CATALOG_SIZE_EXCEEDED',
        DOWNLOAD_SIZE_MISMATCH: 'CATALOG_HASH_MISMATCH', DOWNLOAD_HASH_MISMATCH: 'CATALOG_HASH_MISMATCH',
        DOWNLOAD_WRITE_FAILED: 'CATALOG_WRITE_FAILED', DOWNLOAD_TIMEOUT: 'CATALOG_DOWNLOAD_TIMEOUT',
        DOWNLOAD_CANCELLED: 'CATALOG_DOWNLOAD_CANCELLED', DOWNLOAD_CLEANUP_FAILED: 'CATALOG_CLEANUP_FAILED',
      };
      fail(mapping[error.code] ?? 'CATALOG_DOWNLOAD_FAILED');
    }
  }

  /** For signed artifact descriptors after trust/admission, not a public arbitrary URL API. */
  async downloadToFile(request: BrowserArtifactDownloadRequest): Promise<void> {
    if (!Number.isSafeInteger(request.expectedSize) || request.expectedSize < 1 || request.expectedSize > V3_MAX_COMPRESSED_BYTES)
      fail('DOWNLOAD_SIZE_INVALID');
    try { assertSha256(request.expectedSha256); } catch { fail('DOWNLOAD_DIGEST_INVALID'); }
    this.policy.authorize(request.url);
    await this.transfer({ ...request, catalog: false });
  }

  protected resolveDns(hostname: string): Promise<readonly { address: string; family: number }[]> {
    return dns.lookup(hostname, { all: true, verbatim: true });
  }

  /** TLS certificate and SNI are for the original hostname; only the socket lookup is pinned. */
  protected openResponse(url: URL, pinned: string, signal: AbortSignal): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      const request = https.get(url, {
        signal, agent: false, family: 4, servername: url.hostname, rejectUnauthorized: true,
        headers: { accept: 'application/zip', 'accept-encoding': 'identity' },
        lookup: (_host, options, callback) => {
          if (typeof options === 'object' && options.all)
            (callback as (error: null, addresses: { address: string; family: number }[]) => void)(null, [{ address: pinned, family: 4 }]);
          else (callback as (error: null, address: string, family: number) => void)(null, pinned, 4);
        },
      }, resolve);
      request.setTimeout(this.limits.idleMs, () => request.destroy(new RetryableDownloadError('DOWNLOAD_TIMEOUT')));
      request.on('error', reject);
    });
  }

  private async transfer(input: Transfer): Promise<void> {
    const controller = new AbortController();
    const signal = controller.signal;
    const cancel = () => controller.abort(new BrowserPackageInstallError('DOWNLOAD_CANCELLED'));
    const timer = setTimeout(() => controller.abort(new BrowserPackageInstallError('DOWNLOAD_TIMEOUT')), this.limits.totalMs);
    input.signal?.addEventListener('abort', cancel, { once: true });
    if (input.signal?.aborted) cancel();
    try {
      for (let attempt = 1; ; attempt++) {
        stopped(signal);
        try { await this.attempt(input, attempt, signal); return; }
        catch (error) {
          if (error instanceof BrowserPackageInstallError && error.code === 'DOWNLOAD_CLEANUP_FAILED') throw error;
          stopped(signal);
          if (!(error instanceof RetryableDownloadError) || attempt >= this.limits.attempts) throw error;
          try { await delay(this.limits.retryDelayMs * 2 ** (attempt - 1), undefined, { signal }); }
          catch { stopped(signal); fail('DOWNLOAD_FAILED'); }
        }
      }
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', cancel);
    }
  }

  private async response(input: Transfer, signal: AbortSignal): Promise<IncomingMessage> {
    let url = input.catalog ? catalogUrl(input.url) : this.policy.authorize(input.url);
    for (let redirects = 0; ; redirects++) {
      const hop = new AbortController();
      const cancel = () => hop.abort(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      const timer = setTimeout(() => hop.abort(new RetryableDownloadError('DOWNLOAD_TIMEOUT')), this.limits.connectMs);
      let response: IncomingMessage | undefined;
      try {
        stopped(hop.signal);
        let addresses: readonly { address: string; family: number }[];
        try { addresses = await abortable(this.resolveDns(url.hostname), hop.signal); }
        catch (error) { networkFailure(error, hop.signal, 'DOWNLOAD_DNS_FAILED'); }
        if (!addresses.length || addresses.some(a => a.family !== 4 || !isPublicDownloadIpv4(a.address))) fail('DOWNLOAD_DNS_UNSAFE');
        stopped(hop.signal);
        try { response = await this.openResponse(url, addresses[0].address, hop.signal); }
        catch (error) { networkFailure(error, hop.signal, 'DOWNLOAD_FAILED'); }
        // Keep a listener on the stream even before async iteration begins.
        response.on('error', () => {});
        stopped(hop.signal);
        const status = response.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status)) {
          if (input.catalog || redirects >= this.limits.redirects || typeof response.headers.location !== 'string') fail('DOWNLOAD_HTTP_REJECTED');
          const location = response.headers.location;
          if (/[\x00-\x20\x7f\\]/.test(location) || location.includes('#')) fail('DOWNLOAD_URL_UNSAFE');
          let next: string;
          try { next = new URL(location, url).href; } catch { fail('DOWNLOAD_URL_INVALID'); }
          url = this.policy.authorize(next);
          response.destroy();
          continue;
        }
        if ([408, 429, 500, 502, 503, 504].includes(status)) throw new RetryableDownloadError('DOWNLOAD_HTTP_REJECTED');
        if (status !== 200 || (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) fail('DOWNLOAD_HTTP_REJECTED');
        // Transfer abort is wired directly to the body in attempt(); clear only the header deadline here.
        const result = response;
        response = undefined;
        return result;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        response?.destroy();
      }
    }
  }

  private async attempt(input: Transfer, attempt: number, signal: AbortSignal): Promise<void> {
    let file: fs.promises.FileHandle;
    try {
      file = await fs.promises.open(input.targetFile, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    } catch { fail('DOWNLOAD_WRITE_FAILED'); }
    let complete = false;
    let response: IncomingMessage | undefined;
    const cancel = () => response?.destroy(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const progress = (bytesReceived: number) => {
        try { input.onProgress?.({ attempt, bytesReceived, totalBytes: input.expectedSize }); }
        catch { fail('DOWNLOAD_PROGRESS_FAILED'); }
      };
      stopped(signal);
      progress(0);
      response = await this.response(input, signal);
      stopped(signal);
      const length = response.headers['content-length'];
      const max = input.expectedSize ?? V3_MAX_COMPRESSED_BYTES;
      if (length !== undefined) {
        if (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)) || Number(length) > max) fail('DOWNLOAD_SIZE_EXCEEDED');
        if (input.expectedSize !== undefined && Number(length) !== input.expectedSize) fail('DOWNLOAD_SIZE_MISMATCH');
      }
      const hash = createHash('sha256');
      let total = 0;
      try {
        for await (const data of response) {
          stopped(signal);
          const chunk = data as Buffer;
          total += chunk.length;
          if (total > max) fail('DOWNLOAD_SIZE_EXCEEDED');
          hash.update(chunk);
          try {
            let offset = 0;
            while (offset < chunk.length) {
              const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset);
              if (bytesWritten <= 0) fail('DOWNLOAD_WRITE_FAILED');
              offset += bytesWritten;
            }
          } catch { fail('DOWNLOAD_WRITE_FAILED'); }
          progress(total);
        }
      } catch (error) { networkFailure(error, signal, 'DOWNLOAD_FAILED'); }
      stopped(signal);
      if (input.expectedSize !== undefined ? total !== input.expectedSize : total < 22) fail('DOWNLOAD_SIZE_MISMATCH');
      if (length !== undefined && total !== Number(length)) fail('DOWNLOAD_SIZE_MISMATCH');
      if (hash.digest('hex') !== input.expectedSha256) fail('DOWNLOAD_HASH_MISMATCH');
      try { await file.sync(); } catch { fail('DOWNLOAD_WRITE_FAILED'); }
      stopped(signal);
      complete = true;
    } finally {
      signal.removeEventListener('abort', cancel);
      response?.destroy();
      try { await file.close(); } catch { complete = false; }
      if (signal.aborted) complete = false;
      if (!complete) {
        try { await fs.promises.unlink(input.targetFile); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') fail('DOWNLOAD_CLEANUP_FAILED'); }
      }
    }
    stopped(signal);
    if (!complete) fail('DOWNLOAD_WRITE_FAILED');
  }
}
