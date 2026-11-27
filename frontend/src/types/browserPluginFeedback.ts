/** UI guidance only. Preserve the server reason and never infer successful installation. */
export type BrowserPluginErrorKind = 'uploadStopped' | 'uploadUncertain' | 'tooLarge' | 'uploadBusy' | 'storageUnavailable' | 'windowsBlocked' | 'publisherUntrusted' | 'integrityFailed' | 'lengthRequired' | 'permissionDenied' | 'serverUnavailable';
export function browserPluginErrorKind(error: unknown): BrowserPluginErrorKind | undefined {
  if (!(error instanceof Error)) return undefined;
  const { code, status } = error as Error & { code?: string; status?: number };
  if (error.name === 'AbortError') return 'uploadStopped';
  if (['UPLOAD_NETWORK_ERROR', 'UPLOAD_TIMEOUT', 'UPLOAD_UNEXPECTED_RESPONSE_URL'].includes(error.message) || error instanceof TypeError) return 'uploadUncertain';
  if (code === 'UPLOAD_SPOOL_WINDOWS_ACL_NOT_CERTIFIED') return 'windowsBlocked';
  if (code === 'PUBLISHER_UNTRUSTED' || error.message === 'PUBLISHER_NOT_TRUSTED') return 'publisherUntrusted';
  if (code === 'ARTIFACT_HASH_MISMATCH') return 'integrityFailed';
  if (code === 'UPLOAD_ADMISSION_FULL' || code === 'UPLOAD_SPOOL_FULL') return 'uploadBusy';
  if (code?.startsWith('UPLOAD_SPOOL_')) return 'storageUnavailable';
  if (status === 413 || code === 'UPLOAD_SIZE_EXCEEDED' || code === 'UPLOAD_REQUEST_TOO_LARGE') return 'tooLarge';
  if (status === 411 || code === 'UPLOAD_CONTENT_LENGTH_REQUIRED') return 'lengthRequired';
  if (status === 403) return 'permissionDenied';
  if (status === 502 || status === 503 || status === 504) return 'serverUnavailable';
  return undefined;
}
