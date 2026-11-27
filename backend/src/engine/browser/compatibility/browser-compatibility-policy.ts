import { createHash } from 'node:crypto';
import type {
  BrowserCompatibilityCheckId, BrowserCompatibilityResult,
} from '../contracts/browser-compatibility-result';
import type { BrowserProfileKind, BrowserRuntimeKind } from '../contracts/browser-provider-descriptor';
import type { BrowserPackageRecord } from '../package-store/browser-package-metadata';

/** A missing browser feature is an operator-visible warning, never proof of a safe runtime. */
export type BrowserCompatibilityGateCode =
  | 'PACKAGE_NOT_COMPATIBLE' | 'PACKAGE_REFERENCE_MISMATCH' | 'REPORT_NOT_TRUSTED'
  | 'REPORT_HASH_MISMATCH' | 'REPORT_STALE' | 'VERIFIER_UNSUPPORTED'
  | 'WHATSAPP_VERSION_MISMATCH' | 'RUNTIME_FINGERPRINT_MISMATCH'
  | 'INCOMPLETE_CAPABILITIES' | 'RUNTIME_NOT_SUPPORTED' | 'PROFILE_NOT_PERSISTENT';

export class BrowserCompatibilityGateError extends Error {
  constructor(readonly code: BrowserCompatibilityGateCode) {
    super(`Browser package activation blocked (${code})`);
    this.name = 'BrowserCompatibilityGateError';
  }
}

export interface BrowserTrustedCompatibilityReport {
  /** Only a private backend-owned authenticated verifier report is authoritative. */
  readonly result: BrowserCompatibilityResult;
  readonly runtimeKind: BrowserRuntimeKind;
  readonly profileKind: BrowserProfileKind;
  readonly artifactSha256: string;
  /** Hash of current app build + WhatsApp/Puppeteer versions + test-plan revision. */
  readonly runtimeFingerprint?: string;
}

export interface BrowserTrustedCompatibilityReportReader {
  readVerifiedReport(record: BrowserPackageRecord): Promise<BrowserTrustedCompatibilityReport | null>;
}

export interface BrowserCompatibilityPolicyOptions {
  readonly currentWhatsAppWebJsVersion: string;
  readonly acceptedVerifiers: readonly string[];
  readonly expectedRuntimeFingerprint?: string;
  readonly now?: () => number;
  readonly maxAgeMs?: number;
}

export const BROWSER_SECURITY_CHECKS: readonly BrowserCompatibilityCheckId[] = [
  'executable-present', 'binary-integrity', 'runtime-launch', 'runtime-health',
  'runtime-safe-shutdown',
];
export const BROWSER_CDP_SECURITY_CHECKS: readonly BrowserCompatibilityCheckId[] = [
  'cdp-transport', 'cdp-target-control',
];
export const BROWSER_FEATURE_CHECKS: readonly BrowserCompatibilityCheckId[] = [
  'dom-and-web-apis', 'navigation', 'websocket-network', 'service-worker',
  'indexeddb-persistence', 'indexeddb-indexes', 'indexeddb-transactions',
  'storage-persistence', 'storage-local-access', 'whatsapp-web-initialize', 'whatsapp-authentication',
  'whatsapp-session-restoration',
];
export const ALL_BROWSER_CHECKS: readonly BrowserCompatibilityCheckId[] = [
  ...BROWSER_SECURITY_CHECKS, ...BROWSER_CDP_SECURITY_CHECKS, ...BROWSER_FEATURE_CHECKS,
];
const REPORT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SAFE_REASON = /^[A-Z][A-Z0-9_]{2,63}$/;

/** SHA-256 guarantees content binding, NOT trusted provenance; the reader must authenticate reports. */
export function hashBrowserCompatibilityReport(report: BrowserTrustedCompatibilityReport): string {
  const sortedChecks = [...report.result.checks]
    .map(check => ({ id: check.id, status: check.status, reasonCode: check.reasonCode ?? null }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return createHash('sha256').update(JSON.stringify({
    providerId: report.result.reference.providerId,
    version: report.result.reference.version,
    origin: report.result.reference.origin,
    artifactSha256: report.artifactSha256,
    runtimeKind: report.runtimeKind,
    profileKind: report.profileKind,
    runtimeFingerprint: report.runtimeFingerprint ?? null,
    verifierVersion: report.result.verifierVersion,
    whatsappWebJsVersion: report.result.whatsappWebJsVersion,
    checkedAt: report.result.checkedAt,
    readiness: report.result.readiness,
    checks: sortedChecks,
  })).digest('hex');
}

export interface BrowserCapabilityWarning {
  readonly code: string;
  readonly checkId: BrowserCompatibilityCheckId | 'profile-persistence';
  readonly status: 'failed' | 'unsupported' | 'not-tested';
  readonly consequence: string;
}
export interface BrowserCompatibilityAssessment {
  readonly status: 'ready' | 'ready-with-warnings';
  readonly warnings: readonly BrowserCapabilityWarning[];
  readonly checkedAt: string;
  readonly expiresAt: string;
}

const CONSEQUENCES: Partial<Record<BrowserCompatibilityCheckId, string>> = {
  'indexeddb-persistence': 'IndexedDB records may disappear after a browser restart; WhatsApp may require re-pairing.',
  'indexeddb-indexes': 'IndexedDB index-dependent WhatsApp operations may fail.',
  'indexeddb-transactions': 'IndexedDB transactions may be unreliable; local WhatsApp state can be corrupted.',
  'service-worker': 'Offline behavior and WhatsApp background features may not work.',
  'storage-persistence': 'Cookies or local storage may not survive restart; authentication may be lost.',
  'storage-local-access': 'Local storage or cookies are unavailable even within the current browser session.',
  'whatsapp-web-initialize': 'WhatsApp initialization may fail before QR or READY.',
  'whatsapp-authentication': 'WhatsApp login has not been proven; QR pairing might fail.',
  'whatsapp-session-restoration': 'The session may require a new QR pairing after restart.',
  'websocket-network': 'WhatsApp network transport may fail.',
  'dom-and-web-apis': 'WhatsApp rendering or client scripts may fail.',
  'navigation': 'WhatsApp Web may not load reliably.',
};

/** I4 security-first gate: optional feature limitations cannot block use. */
export class BrowserCompatibilityPolicy {
  private readonly maxAgeMs: number;
  private readonly clock: () => number;

  constructor(private readonly options: BrowserCompatibilityPolicyOptions) {
    this.clock = options.now ?? Date.now;
    this.maxAgeMs = options.maxAgeMs ?? REPORT_MAX_AGE_MS;
    if (!Number.isSafeInteger(this.maxAgeMs) || this.maxAgeMs <= 0 || this.maxAgeMs > REPORT_MAX_AGE_MS)
      throw new Error('Compatibility report freshness window must be at most 24 hours');
  }

  assess(record: BrowserPackageRecord, trusted: BrowserTrustedCompatibilityReport | null): BrowserCompatibilityAssessment {
    if (record.state !== 'compatible' || !record.compatibility || !record.installDirectory || !record.availabilityProbeId)
      throw new BrowserCompatibilityGateError('PACKAGE_NOT_COMPATIBLE');
    if (!trusted) throw new BrowserCompatibilityGateError('REPORT_NOT_TRUSTED');
    const result = trusted.result;
    const reference = record.reference;
    if (result.reference.providerId !== reference.providerId ||
        result.reference.version !== reference.version ||
        result.reference.origin !== 'installed-package' ||
        result.reference.artifactSha256 !== reference.artifactSha256 ||
        trusted.artifactSha256 !== reference.artifactSha256 ||
        trusted.runtimeKind !== record.runtimeKind || trusted.profileKind !== record.profileKind)
      throw new BrowserCompatibilityGateError('PACKAGE_REFERENCE_MISMATCH');
    if (!['chromium-direct', 'managed-cdp', 'container-cdp'].includes(record.runtimeKind))
      throw new BrowserCompatibilityGateError('RUNTIME_NOT_SUPPORTED');
    if (this.options.expectedRuntimeFingerprint && trusted.runtimeFingerprint !== this.options.expectedRuntimeFingerprint)
      throw new BrowserCompatibilityGateError('RUNTIME_FINGERPRINT_MISMATCH');
    if (!this.options.acceptedVerifiers.includes(result.verifierVersion) ||
        record.compatibility.verifierVersion !== result.verifierVersion)
      throw new BrowserCompatibilityGateError('VERIFIER_UNSUPPORTED');
    if (result.whatsappWebJsVersion !== this.options.currentWhatsAppWebJsVersion ||
        !result.whatsappWebJsVersion || result.whatsappWebJsVersion === 'unknown')
      throw new BrowserCompatibilityGateError('WHATSAPP_VERSION_MISMATCH');
    const checkedAt = Date.parse(result.checkedAt);
    const age = this.clock() - checkedAt;
    if (!Number.isFinite(checkedAt) || age < 0 || age > this.maxAgeMs ||
        record.compatibility.checkedAt !== result.checkedAt)
      throw new BrowserCompatibilityGateError('REPORT_STALE');
    if (!Array.isArray(result.checks) || result.checks.length > ALL_BROWSER_CHECKS.length ||
        !['not-tested', 'blocked', 'candidate', 'verified'].includes(result.readiness))
      throw new BrowserCompatibilityGateError('INCOMPLETE_CAPABILITIES');
    const checks = new Map<BrowserCompatibilityCheckId, (typeof result.checks)[number]>();
    for (const check of result.checks) {
      if (!check || typeof check.id !== 'string' || !ALL_BROWSER_CHECKS.includes(check.id) || checks.has(check.id) ||
          !['not-tested', 'passed', 'failed', 'unsupported'].includes(check.status) ||
          (check.reasonCode !== undefined && !SAFE_REASON.test(check.reasonCode)))
        throw new BrowserCompatibilityGateError('INCOMPLETE_CAPABILITIES');
      checks.set(check.id, check);
    }
    if (hashBrowserCompatibilityReport(trusted) !== record.compatibility.reportSha256)
      throw new BrowserCompatibilityGateError('REPORT_HASH_MISMATCH');
    if (result.readiness === 'blocked' || result.readiness === 'not-tested')
      throw new BrowserCompatibilityGateError('INCOMPLETE_CAPABILITIES');
    const security = record.runtimeKind === 'chromium-direct' ? BROWSER_SECURITY_CHECKS :
      [...BROWSER_SECURITY_CHECKS, ...BROWSER_CDP_SECURITY_CHECKS];
    if (security.some(id => checks.get(id)?.status !== 'passed'))
      throw new BrowserCompatibilityGateError('INCOMPLETE_CAPABILITIES');
    const warnings: BrowserCapabilityWarning[] = [];
    for (const id of BROWSER_FEATURE_CHECKS) {
      const status = checks.get(id)?.status ?? 'not-tested';
      if (status === 'passed') continue;
      warnings.push(Object.freeze({ code: checks.get(id)?.reasonCode ?? `${id.toUpperCase().replace(/-/g, '_')}_${status.toUpperCase().replace(/-/g, '_')}`,
        checkId: id, status, consequence: CONSEQUENCES[id] ?? 'Browser capability not proven; WhatsApp features may be degraded.' }));
    }
    if (record.profileKind === 'ephemeral') warnings.push(Object.freeze({
      code: 'EPHEMERAL_PROFILE_DATA_LOSS', checkId: 'profile-persistence', status: 'unsupported',
      consequence: 'The browser profile is ephemeral; the WhatsApp session may require QR pairing each launch.',
    }));
    return Object.freeze({ status: warnings.length ? 'ready-with-warnings' : 'ready',
      warnings: Object.freeze(warnings), checkedAt: result.checkedAt,
      expiresAt: new Date(checkedAt + this.maxAgeMs).toISOString() });
  }

  /** Compatibility with P7 callers, but feature warnings never throw. */
  assertReady(record: BrowserPackageRecord, trusted: BrowserTrustedCompatibilityReport | null): void {
    this.assess(record, trusted);
  }
}
