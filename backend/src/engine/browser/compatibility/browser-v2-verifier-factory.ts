import { createRequire } from 'node:module';
import { BrowserManagedRuntimePlatform } from '../runtime/browser-managed-runtime-platform';
import { BrowserCompatibilityRunner, browserVerifierFingerprint } from './browser-compatibility-runner';
import { BrowserTrustedCompatibilityReportStore } from './browser-trusted-report-store';
import { LocalBrowserVerificationLeases } from './browser-verification-lease';

/**
 * Verifier is backend-owned, explicitly configured and independently attested.
 * Nothing in an installed manifest can enable it or provide verification evidence.
 */
export function createBrowserV2Verifier(
  runtime: BrowserManagedRuntimePlatform, config: NodeJS.ProcessEnv = process.env,
): BrowserCompatibilityRunner | null {
  if (config.BROWSER_V2_VERIFICATION_ENABLED !== 'true' || process.platform !== 'linux' ||
      config.BROWSER_PACKAGE_CLUSTER_MODE === 'true') return null;
  const { root, packages, artifacts, launcher } = runtime;
  const hex = config.BROWSER_V2_REPORT_HMAC_KEY_HEX;
  const build = config.BROWSER_V2_APP_BUILD_ID;
  const revision = config.BROWSER_V2_PROBE_PLAN_REVISION;
  if (!hex || !/^(?:[a-f\d]{2}){32,256}$/i.test(hex) || !build || !revision) return null;
  try {
    const whatsappJson = require.resolve('whatsapp-web.js/package.json');
    const whatsapp = require(whatsappJson) as { version?: unknown };
    const fromWhatsapp = createRequire(require.resolve('whatsapp-web.js'));
    const puppeteer = fromWhatsapp(fromWhatsapp.resolve('puppeteer/package.json')) as { version?: unknown };
    if (typeof whatsapp.version !== 'string' || typeof puppeteer.version !== 'string') return null;
    const environment = { applicationBuild: build, whatsappWebJsVersion: whatsapp.version,
      puppeteerVersion: puppeteer.version, probePlanRevision: revision };
    const fingerprint = browserVerifierFingerprint(environment);
    const reports = new BrowserTrustedCompatibilityReportStore({
      root, hmacKey: Buffer.from(hex, 'hex'), runtimeFingerprint: fingerprint,
      clusterMode: false,
    });
    return new BrowserCompatibilityRunner(packages, artifacts,
      launcher, reports, new LocalBrowserVerificationLeases(root), environment);
  } catch { return null; }
}
