import type { BrowserPackageReservation } from '../package-store/browser-package-metadata';
import { assertPackageIdentity, assertSha256 } from '../package-store/browser-package-metadata';
import type { BrowserHostArch, BrowserHostOs, BrowserProfileKind, BrowserRuntimeKind } from '../contracts/browser-provider-descriptor';

/** Strict, declarative V2 bundle. No entry contains executable installer hooks. */
export interface BrowserPackageV2Manifest {
  readonly schemaVersion: 2;
  readonly providerId: string;
  readonly version: string;
  readonly publisherId: string;
  readonly displayName: string;
  readonly pluginApiVersionRange: '1';
  readonly runtimeKind: BrowserRuntimeKind;
  readonly profileKind: BrowserProfileKind;
  readonly platforms: readonly { readonly os: BrowserHostOs; readonly arch: BrowserHostArch }[];
  readonly files: readonly { readonly path: string; readonly sha256: string; readonly size: number }[];
  readonly entrypoint: string;
  /** Advertised features are informational; absent/unsupported features never prevent installation. */
  readonly declaredCapabilities: readonly string[];
  /** Optional signed host prerequisites; never installer commands or executable hooks. */
  readonly hostRequirements?: {
    readonly abi?: 'gnu' | 'musl' | 'msvc' | 'darwin';
    readonly minGlibc?: string;
    readonly nativeLibraries?: readonly string[];
  };
  /** OCI package metadata is declarative; image pulling/execution remains disabled in I2. */
  readonly ociImage?: string;
}

export class BrowserPackageInstallError extends Error {
  constructor(readonly code: string, message = code) { super(message); this.name = 'BrowserPackageInstallError'; }
}

function fail(code: string): never { throw new BrowserPackageInstallError(code); }
function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void {
  const allowed = new Set([...required, ...optional]);
  if (Object.keys(value).some(k => !allowed.has(k)) || required.some(k => !Object.prototype.hasOwnProperty.call(value, k)))
    fail('MANIFEST_FIELDS_INVALID');
}
function asRecord(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('MANIFEST_INVALID');
  return raw as Record<string, unknown>;
}
function validPath(p: unknown): p is string {
  return typeof p === 'string' && p.length > 0 && p.length <= 180 &&
    !p.includes('\\') && !p.includes(':') && !p.includes('\0') &&
    !p.startsWith('/') && !p.startsWith('~') &&
    p.split('/').every(s => s.length > 0 && s !== '.' && s !== '..' && /^[A-Za-z0-9._-]+$/.test(s)) &&
    !p.split('/').some(s => /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i.test(s) || /[. ]$/.test(s));
}
export function assertSafeBundlePath(p: unknown): asserts p is string {
  if (!validPath(p)) fail('ARCHIVE_PATH_UNSAFE');
}

export function parseBrowserPackageV2Manifest(raw: unknown): BrowserPackageV2Manifest {
  const m = asRecord(raw);
  exactKeys(m, ['schemaVersion', 'providerId', 'version', 'publisherId', 'displayName',
    'pluginApiVersionRange', 'runtimeKind', 'profileKind', 'platforms', 'files', 'entrypoint', 'declaredCapabilities'], ['hostRequirements', 'ociImage']);
  if (m.schemaVersion !== 2 || m.pluginApiVersionRange !== '1') fail('MANIFEST_VERSION_UNSUPPORTED');
  try { assertPackageIdentity(m.providerId as string, m.version as string); }
  catch { fail('MANIFEST_ID_INVALID'); }
  if (typeof m.publisherId !== 'string' || !/^[a-z][a-z0-9-]{2,63}$/.test(m.publisherId) ||
      typeof m.displayName !== 'string' || m.displayName.length < 1 || m.displayName.length > 100 || /[\x00-\x1f]/.test(m.displayName))
    fail('MANIFEST_PUBLISHER_INVALID');
  if (!['chromium-direct', 'managed-cdp', 'container-cdp'].includes(m.runtimeKind as string) ||
      !['chromium-user-data-dir', 'isolated-volume', 'ephemeral'].includes(m.profileKind as string))
    fail('MANIFEST_RUNTIME_INVALID');
  if (!Array.isArray(m.platforms) || m.platforms.length < 1 || m.platforms.length > 12) fail('MANIFEST_PLATFORM_INVALID');
  const platforms = new Set<string>();
  for (const p of m.platforms) {
    const item = asRecord(p);
    exactKeys(item, ['os', 'arch']);
    if (!['linux', 'win32', 'darwin'].includes(item.os as string) ||
        !['x64', 'arm64', 'arm', 'ia32'].includes(item.arch as string)) fail('MANIFEST_PLATFORM_INVALID');
    const key = `${item.os}:${item.arch}`;
    if (platforms.has(key)) fail('MANIFEST_PLATFORM_INVALID');
    platforms.add(key);
  }
  if (!platforms.has(`${process.platform}:${process.arch}`)) fail('PLATFORM_UNSUPPORTED');
  if (!Array.isArray(m.files) || m.files.length < 1 || m.files.length > 128) fail('MANIFEST_FILES_INVALID');
  const files = new Set<string>();
  let total = 0;
  for (const rawFile of m.files) {
    const f = asRecord(rawFile);
    exactKeys(f, ['path', 'sha256', 'size']);
    assertSafeBundlePath(f.path);
    if (!(f.path as string).startsWith('payload/')) fail('MANIFEST_FILE_PATH_INVALID');
    try { assertSha256(f.sha256 as string); } catch { fail('MANIFEST_DIGEST_INVALID'); }
    if (!Number.isSafeInteger(f.size) || (f.size as number) < 1 || (f.size as number) > 32 * 1024 * 1024)
      fail('MANIFEST_FILE_SIZE_INVALID');
    const normalized = (f.path as string).toLowerCase();
    if (files.has(normalized)) fail('MANIFEST_DUPLICATE_FILE');
    files.add(normalized);
    total += f.size as number;
    if (total > 96 * 1024 * 1024) fail('MANIFEST_TOTAL_SIZE_INVALID');
  }
  assertSafeBundlePath(m.entrypoint);
  if (!files.has((m.entrypoint as string).toLowerCase()) ||
      !(m.files as Array<{ path: string }>).some(item => item.path === m.entrypoint)) fail('MANIFEST_ENTRYPOINT_INVALID');
  if (!Array.isArray(m.declaredCapabilities) || m.declaredCapabilities.length > 48 ||
      m.declaredCapabilities.some(c => typeof c !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(c)) ||
      new Set((m.declaredCapabilities as string[]).map(c => c.toLowerCase())).size !== m.declaredCapabilities.length)
    fail('MANIFEST_CAPABILITY_INVALID');
  if (m.hostRequirements !== undefined) {
    const r = asRecord(m.hostRequirements);
    exactKeys(r, [], ['abi', 'minGlibc', 'nativeLibraries']);
    if (r.abi !== undefined && !['gnu', 'musl', 'msvc', 'darwin'].includes(r.abi as string))
      fail('MANIFEST_HOST_REQUIREMENTS_INVALID');
    if (r.minGlibc !== undefined && (typeof r.minGlibc !== 'string' || !/^[0-9]{1,3}\.[0-9]{1,3}$/.test(r.minGlibc) || r.abi !== 'gnu'))
      fail('MANIFEST_HOST_REQUIREMENTS_INVALID');
    if (r.nativeLibraries !== undefined && (!Array.isArray(r.nativeLibraries) || r.nativeLibraries.length > 32 ||
        r.nativeLibraries.some((name: unknown) => typeof name !== 'string' ||
          name.length > 96 || !/^[A-Za-z0-9][A-Za-z0-9_.+-]*\.(?:so(?:\.[0-9]+)*|dll|dylib)$/.test(name)) ||
        new Set((r.nativeLibraries as string[]).map(n => n.toLowerCase())).size !== r.nativeLibraries.length))
      fail('MANIFEST_HOST_REQUIREMENTS_INVALID');
  }
  if (m.ociImage !== undefined && (m.runtimeKind !== 'container-cdp' || typeof m.ociImage !== 'string' ||
      !/^[a-z0-9][a-z0-9._:/-]{1,240}\@sha256:[0-9a-f]{64}$/.test(m.ociImage) ||
      m.ociImage.includes('..') || m.ociImage.includes('//')))
    fail('MANIFEST_OCI_IMAGE_INVALID');
  return m as unknown as BrowserPackageV2Manifest;
}

export function reservationForManifest(manifest: Pick<BrowserPackageV2Manifest, 'providerId' | 'version' | 'runtimeKind' | 'profileKind'>, bundleSha256: string): BrowserPackageReservation {
  return { providerId: manifest.providerId, version: manifest.version, artifactSha256: bundleSha256,
    runtimeKind: manifest.runtimeKind, profileKind: manifest.profileKind };
}
