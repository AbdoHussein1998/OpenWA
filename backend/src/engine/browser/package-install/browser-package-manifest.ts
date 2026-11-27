import { BrowserPackageInstallError, parseBrowserPackageV2Manifest,
  type BrowserPackageV2Manifest } from './browser-package-v2.schema';
import { assertBrowserV3HostPlatform, parseBrowserPackageV3Manifest, type BrowserPackageV3Manifest } from './browser-package-v3.schema';

export type BrowserPackageManifest = BrowserPackageV2Manifest | BrowserPackageV3Manifest;

/** Major-version dispatch never weakens the legacy V2 parser. */
export function parseBrowserPackageManifest(raw: unknown): BrowserPackageManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new BrowserPackageInstallError('MANIFEST_INVALID');
  const version = (raw as Record<string, unknown>).schemaVersion;
  if (version === 2) return parseBrowserPackageV2Manifest(raw);
  if (version === 3) {
    const manifest = parseBrowserPackageV3Manifest(raw);
    // Preserve the installed-artifact reader's existing host admission behavior.
    assertBrowserV3HostPlatform(manifest);
    return manifest;
  }
  throw new BrowserPackageInstallError('MANIFEST_VERSION_UNSUPPORTED');
}
