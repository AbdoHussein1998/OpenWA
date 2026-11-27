import * as path from 'node:path';

/** One deployment-owned package root for NestJS, the trusted verifier, and
 * standalone staging tools. Existing deployments keep the historical cwd path
 * unless an absolute persistent root is explicitly configured. Never derive
 * this from an uploaded manifest, HTTP request, or browser executable. */
export function resolveBrowserPackageRoot(env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd()): string {
  const configured = env.BROWSER_PLUGIN_STORE_ROOT;
  if (configured === undefined || configured === '')
    return path.resolve(cwd, 'data', 'browser-packages', 'v2');
  if (!path.isAbsolute(configured) || configured.includes('\0') ||
      path.resolve(configured) !== configured)
    throw new Error('BROWSER_PLUGIN_STORE_ROOT_UNSAFE');
  return configured;
}
