import * as path from 'path';
import type { BrowserPackageReference } from './contracts/browser-package-reference';
import { BrowserPlatformError } from './contracts/browser-runtime-error';

/**
 * Legacy built-ins/V1 manifests MUST retain the existing `<root>/<session>`
 * location. Only future verified installed packages get a format-versioned root.
 * The namespace is computed here, never trusted from the manifest or API.
 */
export function resolveBrowserProfileNamespace(
  baseRoot: string,
  reference: BrowserPackageReference,
): { readonly root: string; readonly namespace: string; readonly formatMajor: number } {
  if (!/^[a-zA-Z0-9_-]{1,96}$/.test(reference.providerId)) {
    throw new BrowserPlatformError('PROFILE_STRATEGY_UNSUPPORTED');
  }
  if (reference.origin === 'built-in' || reference.origin === 'legacy-v1-manifest') {
    return { root: path.resolve(baseRoot), namespace: 'legacy-shared', formatMajor: 1 };
  }
  if (reference.origin !== 'installed-package') {
    throw new BrowserPlatformError('PROFILE_STRATEGY_UNSUPPORTED');
  }
  // Do not interpret arbitrary versions or paths supplied by a package as a
  // directory name. A future format migration must be explicit and verified.
  const version = /^(0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:[-+][0-9A-Za-z.+-]+)?$/.exec(reference.version);
  if (!version || !Number.isSafeInteger(Number(version[1]))) {
    throw new BrowserPlatformError('PROFILE_STRATEGY_UNSUPPORTED');
  }
  const major = Number(version[1]);
  const namespace = `installed/${reference.providerId}/format-${major}`;
  return {
    root: path.join(path.resolve(baseRoot), '.openwa-provider-profiles', reference.providerId, `format-${major}`),
    namespace,
    formatMajor: major,
  };
}
