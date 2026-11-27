import { createRequire } from 'node:module';
import { BrowserTrustedCompatibilityReportStore, BrowserTrustedReportError } from './browser-trusted-report-store';
import { BrowserCompatibilityGateError, BrowserCompatibilityPolicy,
  type BrowserCapabilityWarning, type BrowserCompatibilityAssessment } from './browser-compatibility-policy';
import { browserVerifierFingerprint, BROWSER_COMPATIBILITY_VERIFIER_VERSION } from './browser-compatibility-runner';
import type { BrowserPackageRecord } from '../package-store/browser-package-metadata';

/** Read-only, trust-enforcing projection. It is NOT a switch authority. */
export const BROWSER_V2_READINESS = Symbol('BROWSER_V2_READINESS');

export type BrowserV2ReportStatus = 'verification-not-configured' | 'verification-required' |
  'blocked' | 'ready' | 'ready-with-warnings';

export interface BrowserV2ReportView {
  readonly providerId: string;
  readonly version: string;
  readonly artifactSha256: string;
  readonly state: BrowserPackageRecord['state'];
  readonly status: BrowserV2ReportStatus;
  readonly reasonCode?: string;
  readonly recordedEvidence: boolean;
  readonly trustedReportAvailable: boolean;
  /** Only report/policy readiness; no installed V2 production launch exists yet. */
  readonly securityReadiness: boolean;
  readonly activationEligible: false;
  readonly warnings: readonly BrowserCapabilityWarning[];
  readonly checks: readonly { id: string; status: string; reasonCode?: string }[];
  readonly checkedAt?: string;
  readonly expiresAt?: string;
  readonly optionalFeaturePolicy: 'warn-only';
}

/** The actual whatsapp-web.js/Puppeteer versions are resolved from the installed modules. */
function runtimeVersions(): { whatsappWebJsVersion: string; puppeteerVersion: string } {
  const whatsappJson = require.resolve('whatsapp-web.js/package.json');
  const whatsapp = require(whatsappJson) as { version?: unknown };
  const fromWhatsapp = createRequire(require.resolve('whatsapp-web.js'));
  const puppeteer = fromWhatsapp(fromWhatsapp.resolve('puppeteer/package.json')) as { version?: unknown };
  if (typeof whatsapp.version !== 'string' || typeof puppeteer.version !== 'string')
    throw new Error('VERIFIER_DEPENDENCY_VERSIONS_UNRESOLVED');
  return { whatsappWebJsVersion: whatsapp.version, puppeteerVersion: puppeteer.version };
}

/**
 * Explicitly opt-in report READING (not running). A partial or invalid setup
 * never weakens the legacy P7 activation guard. HMAC secret must be separate
 * from the public package storage root and from plugin manifests.
 */
export function createBrowserV2ReadinessProjection(root: string,
  config: NodeJS.ProcessEnv = process.env): BrowserV2ReadinessProjection | null {
  const hex = config.BROWSER_V2_REPORT_HMAC_KEY_HEX;
  const build = config.BROWSER_V2_APP_BUILD_ID;
  const probe = config.BROWSER_V2_PROBE_PLAN_REVISION;
  if (!hex || !build || !probe) return null;
  if (!/^(?:[a-f\d]{2}){32,256}$/i.test(hex)) return null;
  try {
    const versions = runtimeVersions();
    const fingerprint = browserVerifierFingerprint({
      applicationBuild: build,
      probePlanRevision: probe,
      ...versions,
    });
    const reports = new BrowserTrustedCompatibilityReportStore({
      root, hmacKey: Buffer.from(hex, 'hex'), runtimeFingerprint: fingerprint,
      clusterMode: config.BROWSER_PACKAGE_CLUSTER_MODE === 'true',
    });
    const policy = new BrowserCompatibilityPolicy({
      currentWhatsAppWebJsVersion: versions.whatsappWebJsVersion,
      acceptedVerifiers: [BROWSER_COMPATIBILITY_VERIFIER_VERSION],
      expectedRuntimeFingerprint: fingerprint,
    });
    return new BrowserV2ReadinessProjection(policy, reports);
  } catch { return null; } // Invalid configuration never yields an activation authority.
}

export class BrowserV2ReadinessProjection {
  constructor(private readonly policy: BrowserCompatibilityPolicy,
    private readonly reports: Pick<BrowserTrustedCompatibilityReportStore, 'readVerifiedReport'>) {}

  async view(record: BrowserPackageRecord): Promise<BrowserV2ReportView> {
    const base = {
      providerId: record.reference.providerId, version: record.reference.version,
      artifactSha256: record.reference.artifactSha256, state: record.state,
      recordedEvidence: !!record.compatibility, activationEligible: false as const,
      optionalFeaturePolicy: 'warn-only' as const,
    };
    try {
      const trusted = await this.reports.readVerifiedReport(record);
      const assessment: BrowserCompatibilityAssessment = this.policy.assess(record, trusted);
      return { ...base, status: assessment.status, securityReadiness: true,
        trustedReportAvailable: true, warnings: assessment.warnings,
        checks: trusted!.result.checks.map(c => ({id:c.id, status:c.status,
          ...(c.reasonCode ? {reasonCode:c.reasonCode} : {})})),
        checkedAt: assessment.checkedAt, expiresAt: assessment.expiresAt };
    } catch (error) {
      const reasonCode = error instanceof BrowserCompatibilityGateError || error instanceof BrowserTrustedReportError
        ? error.code : 'REPORT_READ_FAILED';
      return { ...base, status: 'blocked', reasonCode, securityReadiness: false,
        trustedReportAvailable: false, warnings: [], checks: [] };
    }
  }
}
