import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { FilesystemBrowserPackageStore } from '../package-store/browser-package-store';
import { resolveBrowserPackageRoot } from '../package-store/browser-package-root';
import { assertPackageIdentity } from '../package-store/browser-package-metadata';
import { BrowserManagedRuntimePlatform } from '../runtime/browser-managed-runtime-platform';
import { probeDurableBrowserProfile, type StagingPuppeteer } from './browser-persistence-staging';

/**
 * STAGING ONLY: connects the exact deployed whatsapp-web.js Puppeteer dependency
 * to a signed native browser over the trusted managed-CDP launcher. This never
 * touches production WhatsApp sessions, messages or activation pointers; it
 * uses its own new profile namespace and does not certify security/sandboxing.
 *
 * Run from a PRIVATE Linux staging host after installation and preparation.
 * BROWSER_V3_STAGING_ONLY=true BROWSER_PLUGIN_DURABLE_PROFILE_ROOT=/abs/path \
 * node dist/engine/browser/staging/browser-plugin-staging-cli.js provider version
 */
export async function runBrowserPluginStagingCheck(providerId: string, version: string,
  config: NodeJS.ProcessEnv = process.env) {
  if (process.platform !== 'linux' || config.BROWSER_V3_STAGING_ONLY !== 'true' ||
      config.NODE_ENV === 'production' || config.BROWSER_V2_ACTIVATION_ENABLED === 'true' ||
      config.BROWSER_PACKAGE_CLUSTER_MODE === 'true')
    throw new Error('STAGING_PRIVATE_LINUX_HOST_REQUIRED');
  assertPackageIdentity(providerId, version);
  const profileRoot = config.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT;
  if (!profileRoot || !path.isAbsolute(profileRoot)) throw new Error('STAGING_ABSOLUTE_PROFILE_ROOT_REQUIRED');
  const store = new FilesystemBrowserPackageStore({ root: resolveBrowserPackageRoot(config) });
  const record = await store.get(providerId, version);
  if (!record || record.state === 'quarantined' || !['installed', 'available', 'compatible'].includes(record.state) ||
      record.runtimeKind !== 'managed-cdp' || record.profileKind !== 'isolated-volume')
    throw new Error('STAGING_SIGNED_INSTALLED_VERSION_REQUIRED');
  const runtime = new BrowserManagedRuntimePlatform(store);
  const { artifacts, launcher: harness } = runtime;
  const contract = await artifacts.getLaunchContract(record.reference);
  if (contract.kind !== 'standard-adapter-v1' || contract.proxyMode !== 'none')
    throw new Error('STAGING_UNPROXIED_V3_ADAPTER_REQUIRED');
  // Same launch gate as production; stop before allocating a persistent lease.
  await runtime.launcher.assertNativeLaunchPermitted(runtime.descriptor(record.reference), record.reference);
  const preflight = await artifacts.inspect(record.reference);
  if (!preflight.runnableOnHost) throw new Error('STAGING_ARTIFACT_PREPARATION_REQUIRED');

  const loader = createRequire(require.resolve('whatsapp-web.js'));
  const puppeteer = loader(loader.resolve('puppeteer')) as StagingPuppeteer;
  if (!puppeteer || typeof puppeteer.connect !== 'function')
    throw new Error('STAGING_DEPLOYED_PUPPETEER_UNAVAILABLE');
  const { volumes, leases } = runtime.profiles(profileRoot);
  const sessionId = 'stg-' + randomUUID().replace(/-/g, '').slice(0, 32);
  const lease = await leases.acquire(sessionId, record.reference);
  const descriptor = runtime.descriptor(record.reference);
  let releaseAttempted = false;
  try {
    const evidence = await probeDurableBrowserProfile({
      openSameProfile: async () => {
        const browser = await harness.launchForOwnedSession({
          descriptor, reference: record.reference, lease, volumes,
        });
        // A delayed duplicate stop from an earlier generation must never
        // remove a later generation's durable launch marker.
        let stopping: Promise<void> | undefined;
        return {
          browserWSEndpoint: browser.connection.browserWSEndpoint,
          assertCdpOwned: () => browser.assertCdpOwned(),
          stopAndVerify: () => stopping ??= lease.confirmAttemptStopped(() => browser.stopAndVerify()),
        };
      },
    }, puppeteer);
    releaseAttempted = true;
    await lease.releaseIfNoLaunch();
    return Object.freeze({ providerId, version, artifactSha256: record.reference.artifactSha256,
      ...evidence, productionCertified: false as const });
  } catch (error) {
    if (!releaseAttempted) {
      // Only releases before a spawn or after its positively proven stop;
      // an uncertain launch retains the lease for operator reconciliation.
      try { await lease.releaseIfNoLaunch(); } catch { /* preserve recovery marker */ }
    }
    throw error;
  }
}

if (require.main === module) {
  const [providerId, version, extra] = process.argv.slice(2);
  if (!providerId || !version || extra) {
    process.stderr.write('Usage: browser-plugin-staging-cli <providerId> <version>\n');
    process.exitCode = 2;
  } else {
    void runBrowserPluginStagingCheck(providerId, version).then(
      result => process.stdout.write(JSON.stringify(result, null, 2) + '\n'),
      error => {
        // No browser stdout, CDP endpoint, cookie or source URL in error logs.
        process.stderr.write((error as Error)?.message?.match(/^[A-Z0-9_]+$/)
          ? (error as Error).message + '\n' : 'STAGING_PROBE_FAILED\n');
        process.exitCode = 1;
      },
    );
  }
}
