/** Internal service API. The target is a backend-owned private workspace path,
 * never a manifest value or an administrator-supplied filesystem path. */
export interface BrowserArtifactDownloadRequest {
  readonly url: string;
  readonly expectedSha256: string;
  readonly expectedSize: number;
  readonly targetFile: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: BrowserArtifactDownloadProgress) => void;
}
export interface BrowserArtifactDownloadProgress {
  readonly attempt: number;
  readonly bytesReceived: number;
  /** Catalog downloads may not declare an exact size. */
  readonly totalBytes?: number;
}
export interface BrowserArtifactDownloadOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: BrowserArtifactDownloadProgress) => void;
}
