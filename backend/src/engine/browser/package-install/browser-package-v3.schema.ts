import { assertPackageIdentity, assertSha256 } from '../package-store/browser-package-metadata';
import type { BrowserHostArch, BrowserHostOs } from '../contracts/browser-provider-descriptor';
import { BrowserPackageInstallError, assertSafeBundlePath } from './browser-package-v2.schema';
import { V3_MAX_EXTRACTED_BYTES, V3_MAX_ENTRY_BYTES, V3_MAX_FILES, validateBrowserInstallationSource,
  type BrowserInstallationSource, type BrowserPayloadFile } from './browser-installation-source';
export { V3_MAX_COMPRESSED_BYTES, V3_MAX_EXTRACTED_BYTES, V3_MAX_ENTRY_BYTES, V3_MAX_FILES } from './browser-installation-source';

/**
 * Versioned *data-only* contract. Browser-specific CLI translation lives in the
 * signed native adapter, never in NestJS, package hooks, or user-controlled argv.
 * V2 is deliberately parsed by its original strict parser, without relaxation.
 */
export interface BrowserPackageV3Manifest {
  readonly schemaVersion: 3;
  readonly pluginApiMajor: 2;
  readonly providerId: string;
  readonly displayName: string;
  readonly version: string;
  readonly publisherId: string;
  readonly runtimeKind: 'managed-cdp';
  readonly profileKind: 'isolated-volume';
  readonly platforms: readonly { readonly os: BrowserHostOs; readonly arch: BrowserHostArch }[];
  readonly entrypoint: string;
  readonly executableFiles: readonly string[];
  readonly files: readonly BrowserPayloadFile[];
  readonly installation?: BrowserInstallationSource;
  readonly managedCdp: {
    readonly contract: 'openwa-managed-cdp-v1';
    readonly launchMode: 'standard-adapter-v1';
    readonly discovery: 'attested-loopback-json-version';
    readonly proxyMode: 'none' | 'host-private-channel-v1';
    readonly profileMode: 'private-persistent-directory';
  };
  readonly hostRequirements?: {
    readonly abi?: 'gnu' | 'musl' | 'msvc' | 'darwin';
    readonly minGlibc?: string;
    readonly nativeLibraries?: readonly string[];
  };
  readonly declaredCapabilities: readonly string[];
}

function bad(code: string): never { throw new BrowserPackageInstallError(code); }
function obj(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad('MANIFEST_INVALID');
  return raw as Record<string, unknown>;
}
function keys(raw: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void {
  const permitted = new Set([...required, ...optional]);
  if (Object.keys(raw).some(k => !permitted.has(k)) || required.some(k => !Object.hasOwn(raw, k)))
    bad('MANIFEST_FIELDS_INVALID');
}

export function parseBrowserPackageV3Manifest(raw: unknown): BrowserPackageV3Manifest {
  const m = obj(raw);
  keys(m, ['schemaVersion', 'pluginApiMajor', 'providerId', 'displayName', 'version', 'publisherId',
    'runtimeKind', 'profileKind', 'platforms', 'entrypoint', 'executableFiles', 'files',
    'managedCdp', 'declaredCapabilities'], ['hostRequirements', 'installation']);
  if (m.schemaVersion !== 3 || m.pluginApiMajor !== 2) bad('MANIFEST_VERSION_UNSUPPORTED');
  try { assertPackageIdentity(m.providerId as string, m.version as string); }
  catch { bad('MANIFEST_ID_INVALID'); }
  if (typeof m.publisherId !== 'string' || !/^[a-z][a-z0-9-]{2,63}$/.test(m.publisherId) ||
      typeof m.displayName !== 'string' || !m.displayName.length || m.displayName.length > 100 ||
      /[\x00-\x1f]/.test(m.displayName)) bad('MANIFEST_PUBLISHER_INVALID');
  if (m.runtimeKind !== 'managed-cdp' || m.profileKind !== 'isolated-volume') bad('MANIFEST_RUNTIME_INVALID');
  if (!Array.isArray(m.platforms) || !m.platforms.length || m.platforms.length > 12) bad('MANIFEST_PLATFORM_INVALID');
  const platforms = new Set<string>();
  for (const entry of m.platforms) {
    const p = obj(entry); keys(p, ['os', 'arch']);
    if (typeof p.os !== 'string' || !['linux', 'win32', 'darwin'].includes(p.os) ||
        typeof p.arch !== 'string' || !['x64', 'arm64', 'arm', 'ia32'].includes(p.arch)) bad('MANIFEST_PLATFORM_INVALID');
    const tag = `${p.os}:${p.arch}`;
    if (platforms.has(tag)) bad('MANIFEST_PLATFORM_INVALID');
    platforms.add(tag);
  }
  if (!Array.isArray(m.files) || !m.files.length || m.files.length > V3_MAX_FILES) bad('MANIFEST_FILES_INVALID');
  const paths = new Set<string>();
  const directories = new Map<string, string>();
  let total = 0;
  for (const entry of m.files) {
    const file = obj(entry); keys(file, ['path', 'sha256', 'size'], ['artifactId']);
    assertSafeBundlePath(file.path);
    if (!(file.path as string).startsWith('payload/')) bad('MANIFEST_FILE_PATH_INVALID');
    try { assertSha256(file.sha256 as string); } catch { bad('MANIFEST_DIGEST_INVALID'); }
    if (!Number.isSafeInteger(file.size) || (file.size as number) < 1 ||
        (file.size as number) > V3_MAX_ENTRY_BYTES) bad('MANIFEST_FILE_SIZE_INVALID');
    const low = (file.path as string).toLowerCase();
    if (paths.has(low)) bad('MANIFEST_DUPLICATE_FILE');
    if (directories.has(low)) bad('MANIFEST_FILE_PATH_CONFLICT');
    const parts = (file.path as string).split('/');
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/'), key = dir.toLowerCase();
      if (paths.has(key) || (directories.has(key) && directories.get(key) !== dir))
        bad('MANIFEST_FILE_PATH_CONFLICT');
      directories.set(key, dir);
    }
    paths.add(low);
    total += file.size as number;
    if (total > V3_MAX_EXTRACTED_BYTES) bad('MANIFEST_TOTAL_SIZE_INVALID');
  }
  validateBrowserInstallationSource(m.installation, m.files as BrowserPayloadFile[], platforms.size);
  assertSafeBundlePath(m.entrypoint);
  if (!paths.has((m.entrypoint as string).toLowerCase())) bad('MANIFEST_ENTRYPOINT_INVALID');
  if (!Array.isArray(m.executableFiles) || !m.executableFiles.length || m.executableFiles.length > 32)
    bad('MANIFEST_EXECUTABLES_INVALID');
  const executables = new Set<string>();
  for (const name of m.executableFiles) {
    assertSafeBundlePath(name);
    if (!paths.has(name.toLowerCase()) || !(m.files as Array<{ path: string }>).some(f => f.path === name) ||
        executables.has(name.toLowerCase())) bad('MANIFEST_EXECUTABLES_INVALID');
    executables.add(name.toLowerCase());
  }
  if (!executables.has((m.entrypoint as string).toLowerCase()) ||
      !(m.files as Array<{ path: string }>).some(f => f.path === m.entrypoint)) bad('MANIFEST_ENTRYPOINT_INVALID');
  const cdp = obj(m.managedCdp);
  keys(cdp, ['contract', 'launchMode', 'discovery', 'proxyMode', 'profileMode']);
  if (cdp.contract !== 'openwa-managed-cdp-v1' || cdp.launchMode !== 'standard-adapter-v1' ||
      cdp.discovery !== 'attested-loopback-json-version' ||
      (typeof cdp.proxyMode !== 'string' || !['none', 'host-private-channel-v1'].includes(cdp.proxyMode)) ||
      cdp.profileMode !== 'private-persistent-directory') bad('MANIFEST_CDP_CONTRACT_UNSUPPORTED');
  if (!Array.isArray(m.declaredCapabilities) || m.declaredCapabilities.length > 48 ||
      m.declaredCapabilities.some(c => typeof c !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(c)) ||
      new Set((m.declaredCapabilities as string[]).map(c => c.toLowerCase())).size !== m.declaredCapabilities.length)
    bad('MANIFEST_CAPABILITY_INVALID');
  if (m.hostRequirements !== undefined) {
    const r = obj(m.hostRequirements); keys(r, [], ['abi', 'minGlibc', 'nativeLibraries']);
    if (r.abi !== undefined && (typeof r.abi !== 'string' || !['gnu', 'musl', 'msvc', 'darwin'].includes(r.abi)))
      bad('MANIFEST_HOST_REQUIREMENTS_INVALID');
    if (r.minGlibc !== undefined && (typeof r.minGlibc !== 'string' ||
        !/^[0-9]{1,3}\.[0-9]{1,3}$/.test(r.minGlibc) || r.abi !== 'gnu'))
      bad('MANIFEST_HOST_REQUIREMENTS_INVALID');
    if (r.nativeLibraries !== undefined && (!Array.isArray(r.nativeLibraries) || r.nativeLibraries.length > 32 ||
        r.nativeLibraries.some(name => typeof name !== 'string' || name.length > 96 ||
          !/^[A-Za-z0-9][A-Za-z0-9_.+-]*\.(?:so(?:\.[0-9]+)*|dll|dylib)$/.test(name)) ||
        new Set((r.nativeLibraries as string[]).map(s => s.toLowerCase())).size !== r.nativeLibraries.length))
      bad('MANIFEST_HOST_REQUIREMENTS_INVALID');
  }
  return m as unknown as BrowserPackageV3Manifest;
}

/** Structural parsing is host-neutral; installation/runtime admission calls this explicitly. */
export function assertBrowserV3HostPlatform(manifest: BrowserPackageV3Manifest,
  host: { readonly os: string; readonly arch: string } = { os: process.platform, arch: process.arch }): void {
  if (!manifest.platforms.some(p => p.os === host.os && p.arch === host.arch)) bad('PLATFORM_UNSUPPORTED');
}
