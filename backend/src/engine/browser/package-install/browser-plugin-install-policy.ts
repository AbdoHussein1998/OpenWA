import { BrowserPackageInstallError } from './browser-package-v2.schema';
import { assertBrowserV3HostPlatform, parseBrowserPackageV3Manifest, type BrowserPackageV3Manifest } from './browser-package-v3.schema';

/** Admission for new releases only. The installed-artifact reader retains V2 parsing. */
export function parseNewBrowserPluginManifest(raw: unknown): BrowserPackageV3Manifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new BrowserPackageInstallError('MANIFEST_INVALID');
  const version = (raw as Record<string, unknown>).schemaVersion;
  if (version === 1 || version === 2)
    throw new BrowserPackageInstallError('LEGACY_PLUGIN_FORMAT_UNSUPPORTED');
  if (version !== 3) throw new BrowserPackageInstallError('MANIFEST_VERSION_UNSUPPORTED');
  return parseBrowserPackageV3Manifest(raw);
}

/** New V3 installation admission: structural validity and matching host platform. */
export function parseInstallableBrowserPluginManifest(raw: unknown): BrowserPackageV3Manifest {
  const manifest = parseNewBrowserPluginManifest(raw);
  assertBrowserV3HostPlatform(manifest);
  return manifest;
}
