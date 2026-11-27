import { BrowserV3UploadSpool } from './browser-v3-upload-spool';
import { BrowserPackageInstallError } from './browser-package-v2.schema';

/** Offline maintenance CLI. Run as the API user on the actual shared spool filesystem. */
export function runSpoolRecovery(args: readonly string[], spool = new BrowserV3UploadSpool()): readonly string[] {
  const apply = args.includes('--apply');
  const confirmed = args.includes('--confirm-all-workers-stopped');
  if (args.some(arg => !['--apply', '--confirm-all-workers-stopped'].includes(arg)) ||
      new Set(args).size !== args.length || apply !== confirmed)
    throw new BrowserPackageInstallError('UPLOAD_SPOOL_OFFLINE_CONFIRMATION_REQUIRED');
  return spool.recoverOffline({ apply, allWorkersStopped: confirmed });
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    const files = runSpoolRecovery(args);
    console.log(JSON.stringify({ mode: args.includes('--apply') ? 'removed' : 'dry-run', entries: files }));
  } catch (error) {
    console.error(error instanceof BrowserPackageInstallError ? error.code : 'UPLOAD_SPOOL_RECOVERY_FAILED');
    process.exitCode = 1;
  }
}
