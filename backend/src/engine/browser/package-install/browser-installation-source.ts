import { isIP } from 'node:net';
import { assertSha256 } from '../package-store/browser-package-metadata';
import { assertSafeBundlePath, BrowserPackageInstallError } from './browser-package-v2.schema';

export const V3_MAX_COMPRESSED_BYTES = 1536 * 1024 * 1024;
export const V3_MAX_EXTRACTED_BYTES = 2048 * 1024 * 1024;
export const V3_MAX_ENTRY_BYTES = 1536 * 1024 * 1024;
export const V3_MAX_FILES = 256;
export const V3_MAX_DOWNLOAD_ARTIFACTS = 16;

export interface BrowserPayloadFile {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  /** Absent for a bundled file; otherwise identifies its signed archive. */
  readonly artifactId?: string;
}
export interface BrowserDownloadArtifact {
  readonly id: string;
  readonly url: string;
  readonly sha256: string;
  /** Exact compressed byte count. */
  readonly size: number;
  /** Phase 1 specifies ZIP only; further formats require reviewed extractors. */
  readonly format: 'zip';
  /** Exclusive subtree in the final payload; archive paths are relative to it. */
  readonly destination: string;
}
export type BrowserInstallationSource =
  | { readonly mode: 'bundled' }
  | { readonly mode: 'download'; readonly artifacts: readonly BrowserDownloadArtifact[] };

function fail(code: string): never { throw new BrowserPackageInstallError(code); }
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('MANIFEST_INSTALLATION_INVALID');
  return value as Record<string, unknown>;
}
function exact(value: Record<string, unknown>, fields: readonly string[]): void {
  if (Object.keys(value).length !== fields.length || fields.some(f => !Object.hasOwn(value, f)))
    fail('MANIFEST_INSTALLATION_FIELDS_INVALID');
}
function under(file: string, directory: string): boolean { return file.startsWith(directory + '/'); }
function overlap(a: string, b: string): boolean {
  const x = a.toLowerCase(), y = b.toLowerCase();
  return x === y || under(x, y) || under(y, x);
}

/** Syntax only: Phase 2 must independently enforce approved origins and DNS/TLS policy. */
function assertDownloadUrl(raw: unknown): void {
  if (typeof raw !== 'string' || raw.length > 2048 || /[\x00-\x20\x7f\\]/.test(raw) || !raw.startsWith('https://'))
    fail('MANIFEST_DOWNLOAD_URL_INVALID');
  let url: URL;
  try { url = new URL(raw); } catch { return fail('MANIFEST_DOWNLOAD_URL_INVALID'); }
  if (url.protocol !== 'https:' || url.username || url.password || raw.includes('#') ||
      (url.port && url.port !== '443') || isIP(url.hostname) ||
      !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(url.hostname) ||
      !url.hostname.includes('.') || url.hostname.length > 253 ||
      url.hostname.endsWith('.local') || url.hostname.endsWith('.internal') ||
      url.hostname.endsWith('.localhost') || url.hostname === 'localhost')
    fail('MANIFEST_DOWNLOAD_URL_INVALID');
}

/** Validate source ownership against the complete, signed final inventory. No I/O. */
export function validateBrowserInstallationSource(raw: unknown, files: readonly BrowserPayloadFile[], platformCount: number): void {
  if (raw === undefined) {
    if (files.some(f => Object.hasOwn(f, 'artifactId'))) fail('MANIFEST_FILE_SOURCE_INVALID');
    return;
  }
  const source = record(raw);
  if (source.mode === 'bundled') {
    exact(source, ['mode']);
    if (files.some(f => Object.hasOwn(f, 'artifactId'))) fail('MANIFEST_FILE_SOURCE_INVALID');
    return;
  }
  if (source.mode !== 'download') fail('MANIFEST_INSTALLATION_MODE_INVALID');
  exact(source, ['mode', 'artifacts']);
  // The release identity and inventory are not platform-specific; avoid ambiguous selection.
  if (platformCount !== 1) fail('MANIFEST_DOWNLOAD_PLATFORM_INVALID');
  if (!Array.isArray(source.artifacts) || !source.artifacts.length || source.artifacts.length > V3_MAX_DOWNLOAD_ARTIFACTS)
    fail('MANIFEST_DOWNLOAD_ARTIFACTS_INVALID');
  const artifacts = new Map<string, string>();
  let compressed = 0;
  for (const item of source.artifacts) {
    const a = record(item);
    exact(a, ['id', 'url', 'sha256', 'size', 'format', 'destination']);
    if (typeof a.id !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(a.id) || artifacts.has(a.id))
      fail('MANIFEST_DOWNLOAD_ID_INVALID');
    assertDownloadUrl(a.url);
    try { assertSha256(a.sha256 as string); } catch { fail('MANIFEST_DOWNLOAD_DIGEST_INVALID'); }
    if (a.format !== 'zip') fail('MANIFEST_DOWNLOAD_FORMAT_UNSUPPORTED');
    if (!Number.isSafeInteger(a.size) || (a.size as number) < 1 || (a.size as number) > V3_MAX_COMPRESSED_BYTES)
      fail('MANIFEST_DOWNLOAD_SIZE_INVALID');
    compressed += a.size as number;
    if (compressed > V3_MAX_COMPRESSED_BYTES) fail('MANIFEST_DOWNLOAD_TOTAL_SIZE_INVALID');
    assertSafeBundlePath(a.destination);
    if (!a.destination.startsWith('payload/')) fail('MANIFEST_DOWNLOAD_DESTINATION_INVALID');
    const destination = a.destination;
    if ([...artifacts.values()].some(other => overlap(destination, other))) fail('MANIFEST_DOWNLOAD_DESTINATION_CONFLICT');
    artifacts.set(a.id, destination);
  }
  const used = new Set<string>();
  for (const file of files) {
    if (!Object.hasOwn(file, 'artifactId')) {
      if ([...artifacts.values()].some(dir => overlap(file.path, dir))) fail('MANIFEST_FILE_SOURCE_CONFLICT');
      continue;
    }
    if (typeof file.artifactId !== 'string') fail('MANIFEST_FILE_SOURCE_INVALID');
    const dir = artifacts.get(file.artifactId);
    if (!dir || !under(file.path, dir)) fail('MANIFEST_FILE_SOURCE_INVALID');
    used.add(file.artifactId);
  }
  if (used.size !== artifacts.size) fail('MANIFEST_DOWNLOAD_ARTIFACT_UNUSED');
}

export function browserInstallationMode(manifest: { readonly installation?: BrowserInstallationSource }): BrowserInstallationSource['mode'] {
  return manifest.installation?.mode ?? 'bundled';
}

/** Operates on a parsed manifest. Never modify the original signed JSON bytes. */
export function bundledBrowserFiles(manifest: { readonly files: readonly BrowserPayloadFile[] }): readonly BrowserPayloadFile[] {
  return manifest.files.filter(file => file.artifactId === undefined);
}
