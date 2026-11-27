import type { BrowserPackageRecord } from '../package-store/browser-package-metadata';
import type { BrowserTrustedCompatibilityReport } from './browser-compatibility-policy';
import { BROWSER_SECURITY_CHECKS, BROWSER_CDP_SECURITY_CHECKS,
  BrowserCompatibilityPolicy, hashBrowserCompatibilityReport } from './browser-compatibility-policy';
import { BrowserV2ReadinessProjection, createBrowserV2ReadinessProjection } from './browser-v2-readiness-projection';

const NOW = Date.parse('2026-11-23T12:00:00Z');
const ref = { origin: 'installed-package' as const, providerId: 'obs-test',
  version: '1.2.3', artifactSha256: 'a'.repeat(64) };
function fixture(checkedAt = '2026-11-23T11:59:00Z', badSecurity = false) {
  const report: BrowserTrustedCompatibilityReport = {
    artifactSha256: ref.artifactSha256, runtimeKind: 'managed-cdp', profileKind: 'isolated-volume',
    runtimeFingerprint: 'b'.repeat(64),
    result: { reference: ref, verifierVersion: 'openwa-i4-probe-v1',
      whatsappWebJsVersion: '1.34.8', checkedAt, readiness: 'candidate',
      checks: [...BROWSER_SECURITY_CHECKS, ...BROWSER_CDP_SECURITY_CHECKS].map(id => ({
        id, status: badSecurity && id === 'runtime-safe-shutdown' ? 'failed' as const : 'passed' as const,
      })).concat([{ id: 'indexeddb-persistence', status: 'unsupported', reasonCode: 'INDEXEDDB_UNSUPPORTED' }] as any),
    },
  };
  const record = {
    schemaVersion: 2, reference: ref, runtimeKind: 'managed-cdp', profileKind: 'isolated-volume',
    state: 'compatible', revision: 5, installDirectory: '/private/artifact', availabilityProbeId: 'test',
    createdAt: checkedAt, updatedAt: checkedAt,
    compatibility: { reportSha256: hashBrowserCompatibilityReport(report),
      verifierVersion: report.result.verifierVersion, checkedAt },
  } as BrowserPackageRecord;
  const policy = new BrowserCompatibilityPolicy({ currentWhatsAppWebJsVersion: '1.34.8',
    acceptedVerifiers: ['openwa-i4-probe-v1'], expectedRuntimeFingerprint: 'b'.repeat(64), now: () => NOW });
  return { report, record, policy };
}

describe('I5 continuation: authenticated report projection is read-only and warning-tolerant', () => {
  it('accepts unsupported IndexedDB as a warning but never claims activation is wired', async () => {
    const s = fixture();
    const reader = new BrowserV2ReadinessProjection(s.policy, {readVerifiedReport: async () => s.report});
    const view = await reader.view(s.record);
    expect(view.status).toBe('ready-with-warnings');
    expect(view.securityReadiness).toBe(true);
    expect(view.warnings.some(w => w.checkId === 'indexeddb-persistence')).toBe(true);
    expect(view.activationEligible).toBe(false);
    expect(view.artifactSha256).toBe(ref.artifactSha256);
  });
  it('blocks missing, forged, or expired evidence', async () => {
    const s = fixture();
    const missing = new BrowserV2ReadinessProjection(s.policy, {readVerifiedReport: async () => null});
    expect((await missing.view(s.record)).reasonCode).toBe('REPORT_NOT_TRUSTED');
    const forged = new BrowserV2ReadinessProjection(s.policy, {readVerifiedReport: async () => ({
      ...s.report, artifactSha256: 'f'.repeat(64) })});
    expect((await forged.view(s.record)).securityReadiness).toBe(false);
    const expired = fixture('2026-11-20T11:59:00Z');
    const old = new BrowserV2ReadinessProjection(expired.policy, {readVerifiedReport: async () => expired.report});
    expect((await old.view(expired.record)).reasonCode).toBe('REPORT_STALE');
  });
  it('blocks a failed security check even when optional features are non-blocking', async () => {
    const s = fixture(undefined, true);
    const reader = new BrowserV2ReadinessProjection(s.policy, {readVerifiedReport: async () => s.report});
    const view = await reader.view(s.record);
    expect(view.securityReadiness).toBe(false);
    expect(view.activationEligible).toBe(false);
  });
  it('does not enable a report reader from missing or malformed trust configuration', () => {
    expect(createBrowserV2ReadinessProjection('/tmp/test-plugins', {})).toBeNull();
    expect(createBrowserV2ReadinessProjection('/tmp/test-plugins', {
      BROWSER_V2_REPORT_HMAC_KEY_HEX: 'not-hex', BROWSER_V2_APP_BUILD_ID: 'test',
      BROWSER_V2_PROBE_PLAN_REVISION: 'i4-test',
    })).toBeNull();
  });
});
