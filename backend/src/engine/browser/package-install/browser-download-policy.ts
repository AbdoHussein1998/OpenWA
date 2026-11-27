import { isIP } from 'node:net';
import { BrowserPackageInstallError } from './browser-package-v2.schema';

/** Deliberately IPv4-only until IPv6 address classification is implemented. */
export function isPublicDownloadIpv4(address: string): boolean {
  if (isIP(address) !== 4) return false;
  const [a, b, c] = address.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    a === 100 && b >= 64 && b <= 127 || a === 169 && b === 254 ||
    a === 172 && b >= 16 && b <= 31 || address === '168.63.129.16' ||
    a === 192 && (b === 168 || b === 0 && (c === 0 || c === 2) || b === 88 && c === 99) ||
    a === 198 && (b === 18 || b === 19 || b === 51 && c === 100) ||
    a === 203 && b === 0 && c === 113);
}

export function parseArtifactDownloadUrl(input: unknown): URL {
  if (typeof input !== 'string' || input.length > 2048 || !input.startsWith('https://') ||
      /[\x00-\x20\x7f\\]/.test(input) || input.includes('#'))
    throw new BrowserPackageInstallError('DOWNLOAD_URL_UNSAFE');
  let url: URL;
  try { url = new URL(input); } catch { throw new BrowserPackageInstallError('DOWNLOAD_URL_INVALID'); }
  if (url.protocol !== 'https:' || (url.port && url.port !== '443') || url.username || url.password ||
      isIP(url.hostname) !== 0 || url.hostname.length > 253 || !url.hostname.includes('.') ||
      !url.hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) ||
      ['.local', '.internal', '.localhost', '.home.arpa', '.onion', '.test', '.invalid'].some(s => url.hostname.endsWith(s)))
    throw new BrowserPackageInstallError('DOWNLOAD_URL_UNSAFE');
  return url;
}

/** Exact origin allowlist; no wildcard, path, query or implicit trust in a signed URL. */
export class BrowserDownloadPolicy {
  private readonly origins = new Set<string>();
  constructor(approvedOrigins?: readonly string[]) {
    let entries: unknown = approvedOrigins;
    if (entries === undefined) {
      try { entries = JSON.parse(process.env.BROWSER_PLUGIN_DOWNLOAD_ORIGINS ?? '[]'); }
      catch { throw new BrowserPackageInstallError('DOWNLOAD_POLICY_INVALID'); }
    }
    if (!Array.isArray(entries) || entries.length > 64) throw new BrowserPackageInstallError('DOWNLOAD_POLICY_INVALID');
    for (const entry of entries) {
      try {
        const url = parseArtifactDownloadUrl(entry);
        if (entry !== url.origin && entry !== url.origin + '/') throw new Error('not an origin');
        this.origins.add(url.origin);
      } catch { throw new BrowserPackageInstallError('DOWNLOAD_POLICY_INVALID'); }
    }
  }
  authorize(input: string): URL {
    const url = parseArtifactDownloadUrl(input);
    if (!this.origins.has(url.origin)) throw new BrowserPackageInstallError('DOWNLOAD_ORIGIN_NOT_APPROVED');
    return url;
  }
}
