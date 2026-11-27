import type { BrowserPackageRecord } from '../package-store/browser-package-metadata';
import { BrowserCompatibilityPolicy, BrowserCompatibilityGateError,
  type BrowserCompatibilityAssessment, type BrowserTrustedCompatibilityReportReader } from './browser-compatibility-policy';

export type BrowserAdminCompatibilityStatus =
  | 'not-installed' | 'installed-unverified' | 'blocked' | 'assessment-expired' | 'runnable'
  | 'runnable-with-warnings';

export interface BrowserCompatibilityStatusSummary {
  readonly status: BrowserAdminCompatibilityStatus;
  readonly reasonCode?: string;
  readonly assessment?: BrowserCompatibilityAssessment;
  readonly providerId?: string;
  readonly version?: string;
}

/** Future I5 read model. No endpoint, activation path or package mutation. */
export class BrowserCompatibilityStatusReader {
  constructor(private readonly reader: BrowserTrustedCompatibilityReportReader,
    private readonly policy: BrowserCompatibilityPolicy) {}

  async describe(record: BrowserPackageRecord | null): Promise<BrowserCompatibilityStatusSummary> {
    if (!record) return {status:'not-installed'};
    const identity = {providerId:record.reference.providerId, version:record.reference.version};
    if (record.state !== 'compatible' || !record.compatibility)
      return {...identity, status:record.state === 'installed' || record.state === 'available' ?
        'installed-unverified' : 'blocked', reasonCode:'PACKAGE_NOT_COMPATIBLE'};
    try {
      const report = await this.reader.readVerifiedReport(record);
      const assessment = this.policy.assess(record, report);
      return {...identity, status:assessment.warnings.length ? 'runnable-with-warnings' : 'runnable', assessment};
    } catch (error) {
      const code = error instanceof BrowserCompatibilityGateError ? error.code : 'REPORT_NOT_TRUSTED';
      return {...identity, status:code === 'REPORT_STALE' ? 'assessment-expired' : 'blocked', reasonCode:code};
    }
  }
}
