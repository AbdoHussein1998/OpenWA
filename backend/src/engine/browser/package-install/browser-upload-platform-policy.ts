/** The same fail-closed platform policy controls HTTP admission, spool access
 * and capability discovery. A read-only host diagnostic cannot enable uploads. */
export function browserUploadPlatformPolicy(platform: NodeJS.Platform = process.platform):
  { readonly supported: boolean; readonly blocker: 'UPLOAD_SPOOL_WINDOWS_ACL_NOT_CERTIFIED' | null } {
  return platform === 'win32'
    ? { supported: false, blocker: 'UPLOAD_SPOOL_WINDOWS_ACL_NOT_CERTIFIED' }
    : { supported: true, blocker: null };
}
