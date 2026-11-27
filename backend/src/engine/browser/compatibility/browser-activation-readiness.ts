import type { BrowserPackageRecord } from '../package-store/browser-package-metadata';
import type { BrowserPackageStore } from '../package-store/browser-package-store';
import { BrowserCompatibilityGateError, BrowserCompatibilityPolicy,
  type BrowserTrustedCompatibilityReportReader, type BrowserCompatibilityAssessment } from './browser-compatibility-policy';

/**
 * Trusted readiness boundary for future installer/runtime wiring.
 * No report reader is registered in P7: installed V2 packages fail closed.
 * This does not launch a browser, change package metadata, or manipulate profiles.
 */
export class BrowserActivationReadiness {
  constructor(private readonly packages: BrowserPackageStore,
    private readonly policy: BrowserCompatibilityPolicy,
    private readonly reports?: BrowserTrustedCompatibilityReportReader) {}

  async assessReady(providerId: string, version: string, artifactSha256: string): Promise<{ record: BrowserPackageRecord; assessment: BrowserCompatibilityAssessment }> {
    const record = await this.packages.get(providerId, version);
    if (!record || record.reference.artifactSha256 !== artifactSha256)
      throw new BrowserCompatibilityGateError('PACKAGE_REFERENCE_MISMATCH');
    if (record.state !== 'compatible') throw new BrowserCompatibilityGateError('PACKAGE_NOT_COMPATIBLE');
    const trustedReport = this.reports ? await this.reports.readVerifiedReport(record) : null;
    const assessment = this.policy.assess(record, trustedReport);
    return { record, assessment };
  }

  async requireReady(providerId: string, version: string, artifactSha256: string): Promise<BrowserPackageRecord> {
    return (await this.assessReady(providerId, version, artifactSha256)).record;
  }
}
