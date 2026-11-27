import * as fs from 'node:fs';
import * as path from 'node:path';
import { BrowserFileBundle } from './browser-file-bundle';
import { BrowserPackageInstallError } from './browser-package-v2.schema';
import { parseBrowserPackageV3Manifest, V3_MAX_EXTRACTED_BYTES, type BrowserPackageV3Manifest } from './browser-package-v3.schema';
import type { BrowserArtifactDownloadRequest, BrowserArtifactDownloadProgress } from './browser-artifact-download.types';
import { extractBrowserArtifact } from './browser-artifact-extractor';
import { assertMaterializationActive, assertPrivateMaterializationDirectory, verifyMaterializedBrowserPayload } from './browser-payload-inventory';

export interface MaterializeBrowserPayloadRequest {
  readonly bundle: BrowserFileBundle;
  /** Exact bytes already authenticated by the caller against current publisher trust. */
  readonly manifestBytes: Buffer;
  readonly signature: Buffer;
  /** Nonexistent target under an existing exclusive, private backend-owned parent. */
  readonly stage: string;
  /** Optional backend job identifier for recoverable scratch naming. */
  readonly jobId?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (artifactId: string, progress: BrowserArtifactDownloadProgress) => void;
}
export interface MaterializedBrowserPayload {
  readonly root: string;
  readonly manifest: BrowserPackageV3Manifest;
  readonly payloadBytes: number;
}

/** No journal, lease, quota reservation, publication, or runtime admission here.
 * Phase 4 owns those operations and must authenticate metadata before calling. */
export class BrowserPayloadMaterializer {
  constructor(private readonly fetcher: { downloadToFile(request: BrowserArtifactDownloadRequest): Promise<void> }) {}

  async materialize(request: MaterializeBrowserPayloadRequest): Promise<MaterializedBrowserPayload> {
    const { bundle, stage, signal } = request;
    const manifestBytes = Buffer.from(request.manifestBytes), signature = Buffer.from(request.signature);
    assertMaterializationActive(signal);
    if (manifestBytes.length < 1 || manifestBytes.length > 128 * 1024 || signature.length !== 64 ||
        !(await bundle.metadata('manifest.json', 128 * 1024)).equals(manifestBytes) ||
        !(await bundle.metadata('manifest.sig', 64)).equals(signature))
      throw new BrowserPackageInstallError('MATERIALIZATION_METADATA_MISMATCH');
    let raw: unknown;
    try { raw = JSON.parse(manifestBytes.toString('utf8')); }
    catch { throw new BrowserPackageInstallError('MANIFEST_JSON_INVALID'); }
    const manifest = parseBrowserPackageV3Manifest(raw);
    const payloadBytes = manifest.files.reduce((sum, file) => sum + file.size, 0);
    if (payloadBytes + manifestBytes.length + signature.length > V3_MAX_EXTRACTED_BYTES)
      throw new BrowserPackageInstallError('MATERIALIZATION_SIZE_EXCEEDED');
    await bundle.verifyBundledFiles(manifest, signal);
    if (!path.isAbsolute(stage) || path.resolve(stage) !== stage || stage === path.dirname(stage))
      throw new BrowserPackageInstallError('MATERIALIZATION_DIRECTORY_UNSAFE');
    assertPrivateMaterializationDirectory(path.dirname(stage));
    let stageOwned = false;
    let scratch: string | undefined;
    try {
      assertMaterializationActive(signal);
      // Never delete or overwrite a directory that this invocation did not create.
      fs.mkdirSync(stage, { mode: 0o700 });
      stageOwned = true;
      assertPrivateMaterializationDirectory(stage);
      await bundle.writeBundledFiles(manifest, stage, signal);
      if (manifest.installation?.mode === 'download') {
        // Sibling of stage, never part of the installed payload. Phase 4 recovers
        // any orphaned workspace after process crash, under its installation lease.
        if (request.jobId !== undefined) {
          if (!/^[0-9a-f-]{36}$/.test(request.jobId)) throw new BrowserPackageInstallError('JOB_ID_INVALID');
          const target = path.join(path.dirname(stage), `.materialize-${request.jobId}`);
          fs.mkdirSync(target, { mode: 0o700 });
          scratch = target;
        } else scratch = fs.mkdtempSync(path.join(path.dirname(stage), '.materialize-'));
        assertPrivateMaterializationDirectory(scratch);
        for (const artifact of manifest.installation.artifacts) {
          assertMaterializationActive(signal);
          const archive = path.join(scratch, `${artifact.id}.zip`);
          await this.fetcher.downloadToFile({ url: artifact.url, expectedSha256: artifact.sha256,
            expectedSize: artifact.size, targetFile: archive, signal,
            onProgress: request.onProgress ? progress => request.onProgress!(artifact.id, progress) : undefined });
          await extractBrowserArtifact(archive, artifact, manifest, stage, signal);
          fs.unlinkSync(archive);
        }
        fs.rmdirSync(scratch);
        scratch = undefined;
      }
      await verifyMaterializedBrowserPayload(stage, manifest, manifestBytes, signature, signal);
      return { root: stage, manifest, payloadBytes };
    } catch (error) {
      let cleanupFailed = false;
      for (const owned of [scratch, stageOwned ? stage : undefined]) {
        if (!owned) continue;
        try { fs.rmSync(owned, { recursive: true, force: true }); }
        catch { cleanupFailed = true; }
      }
      if (cleanupFailed) throw new BrowserPackageInstallError('MATERIALIZATION_CLEANUP_FAILED');
      throw error;
    }
  }
}
