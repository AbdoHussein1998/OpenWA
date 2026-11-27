import * as fs from 'node:fs';
import * as path from 'node:path';
import { BrowserFileBundle } from './browser-file-bundle';
import { BrowserPackageInstallError, assertSafeBundlePath } from './browser-package-v2.schema';
import type { BrowserDownloadArtifact } from './browser-installation-source';
import type { BrowserPackageV3Manifest } from './browser-package-v3.schema';
import { assertMaterializationActive, assertPrivateMaterializationDirectory } from './browser-payload-inventory';

/** Extract one pinned file-only ZIP into its exclusive signed subtree. The stage
 * is new, backend-owned and unpublished. No shell, archive modes or hooks. */
export async function extractBrowserArtifact(archive: string, artifact: BrowserDownloadArtifact,
    manifest: BrowserPackageV3Manifest, stage: string, signal?: AbortSignal): Promise<void> {
  assertMaterializationActive(signal);
  assertPrivateMaterializationDirectory(stage);
  if (artifact.format !== 'zip') throw new BrowserPackageInstallError('MANIFEST_DOWNLOAD_FORMAT_UNSUPPORTED');
  const stat = fs.lstatSync(archive);
  if (!stat.isFile() || stat.nlink !== 1 || stat.isSymbolicLink() || stat.size !== artifact.size)
    throw new BrowserPackageInstallError('ARTIFACT_ARCHIVE_SIZE_MISMATCH');
  const bundle = await BrowserFileBundle.openArtifact(archive);
  if (await bundle.digestSha256(signal) !== artifact.sha256)
    throw new BrowserPackageInstallError('ARTIFACT_ARCHIVE_HASH_MISMATCH');
  const prefix = artifact.destination + '/';
  const files = manifest.files.filter(file => file.artifactId === artifact.id).map(file => {
    if (!file.path.startsWith(prefix)) throw new BrowserPackageInstallError('MANIFEST_FILE_SOURCE_INVALID');
    return { ...file, path: file.path.slice(prefix.length) };
  });
  // The manifest parser has already validated the destination and all final paths.
  // Explicitly re-check the destination here as this is the extraction boundary.
  assertSafeBundlePath(artifact.destination);
  const destination = path.join(stage, ...artifact.destination.split('/'));
  if (!destination.startsWith(stage + path.sep + 'payload' + path.sep) || files.length === 0)
    throw new BrowserPackageInstallError('MANIFEST_FILE_SOURCE_INVALID');
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  assertPrivateMaterializationDirectory(path.dirname(destination));
  fs.mkdirSync(destination, { mode: 0o700 });
  await bundle.writeArtifactFiles(files, destination, signal);
  assertMaterializationActive(signal);
}
