import { BrowserCompatibilityPolicy, BrowserCompatibilityGateError,
  hashBrowserCompatibilityReport, type BrowserTrustedCompatibilityReport } from './browser-compatibility-policy';
import type { BrowserPackageRecord } from '../package-store/browser-package-metadata';
import type { BrowserCompatibilityCheckId } from '../contracts/browser-compatibility-result';

const NOW = Date.parse('2026-11-23T08:00:00.000Z');
const SHA = 'f'.repeat(64);
const BASE_CHECKS: readonly BrowserCompatibilityCheckId[] = [
  'executable-present', 'binary-integrity', 'runtime-launch', 'runtime-health', 'runtime-safe-shutdown', 'dom-and-web-apis',
  'navigation', 'websocket-network', 'service-worker', 'indexeddb-persistence',
  'indexeddb-indexes', 'indexeddb-transactions', 'storage-persistence',
  'whatsapp-web-initialize', 'whatsapp-authentication', 'whatsapp-session-restoration',
];
function fixture(runtime: 'chromium-direct' | 'managed-cdp' = 'chromium-direct') {
  const trusted: BrowserTrustedCompatibilityReport = {
    artifactSha256: SHA, runtimeKind: runtime, profileKind: 'isolated-volume',
    result: {
      reference: { providerId: 'obscura', version: '0.2.7', origin: 'installed-package', artifactSha256: SHA },
      verifierVersion: 'openwa-probe-v2', checkedAt: new Date(NOW - 60_000).toISOString(),
      whatsappWebJsVersion: '1.34.8', readiness: 'verified',
      checks: [...BASE_CHECKS, ...(runtime === 'managed-cdp' ? ['cdp-transport' as const, 'cdp-target-control' as const] : [])]
        .map(id => ({ id, status: 'passed' as const })),
    },
  };
  const record: BrowserPackageRecord = {
    schemaVersion: 2, reference: trusted.result.reference as BrowserPackageRecord['reference'],
    runtimeKind: runtime, profileKind: 'isolated-volume', state: 'compatible', revision: 3,
    installDirectory: '/private/plugin/obscura', availabilityProbeId: 'local-probe',
    createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString(),
    compatibility: { verifierVersion: 'openwa-probe-v2', checkedAt: trusted.result.checkedAt,
      reportSha256: hashBrowserCompatibilityReport(trusted) },
  };
  return { trusted, record };
}
const policy = new BrowserCompatibilityPolicy({ currentWhatsAppWebJsVersion: '1.34.8',
  acceptedVerifiers: ['openwa-probe-v2'], now: () => NOW });

describe('P7 pinned browser compatibility policy', () => {
  it('accepts a complete, pinned, recent independent verification report', () => {
    const f = fixture('managed-cdp');
    expect(() => policy.assertReady(f.record, f.trusted)).not.toThrow();
  });
  it('denies package metadata without independently trusted report content', () => {
    const f = fixture();
    expect(() => policy.assertReady(f.record, null)).toThrow(BrowserCompatibilityGateError);
  });
  it('denies installed or quarantined state even if a report is supplied', () => {
    const f = fixture();
    expect(() => policy.assertReady({ ...f.record, state: 'available' }, f.trusted))
      .toThrow(/PACKAGE_NOT_COMPATIBLE/);
  });
  it('denies wrong artifact and version', () => {
    const f = fixture();
    expect(() => policy.assertReady({ ...f.record, reference: { ...f.record.reference, version: '0.2.8' } }, f.trusted))
      .toThrow(/PACKAGE_REFERENCE_MISMATCH/);
    expect(() => policy.assertReady({ ...f.record, reference: { ...f.record.reference, artifactSha256: 'e'.repeat(64) } }, f.trusted))
      .toThrow(/PACKAGE_REFERENCE_MISMATCH/);
  });
  it('denies stale reports and changed runtime versions', () => {
    const f = fixture();
    const stalePolicy = new BrowserCompatibilityPolicy({ currentWhatsAppWebJsVersion: '1.34.8',
      acceptedVerifiers: ['openwa-probe-v2'], now: () => NOW + 25 * 3600_000 });
    expect(() => stalePolicy.assertReady(f.record, f.trusted)).toThrow(/REPORT_STALE/);
    const mismatchedPolicy = new BrowserCompatibilityPolicy({ currentWhatsAppWebJsVersion: '1.35.0',
      acceptedVerifiers: ['openwa-probe-v2'], now: () => NOW });
    expect(() => mismatchedPolicy.assertReady(f.record, f.trusted)).toThrow(/WHATSAPP_VERSION_MISMATCH/);
  });
  it('warns about incomplete IndexedDB indexing while blocking missing CDP transport', () => {
    const f = fixture('managed-cdp');
    const missing = { ...f.trusted, result: { ...f.trusted.result,
      checks: f.trusted.result.checks.filter(check => check.id !== 'indexeddb-indexes') } };
    const corresponding = { ...f.record, compatibility: { ...f.record.compatibility!,
      reportSha256: hashBrowserCompatibilityReport(missing) } };
    expect(policy.assess(corresponding, missing).warnings.some(w => w.checkId === 'indexeddb-indexes')).toBe(true);
    const withoutCdp = { ...f.trusted, result: { ...f.trusted.result,
      checks: f.trusted.result.checks.filter(check => check.id !== 'cdp-transport') } };
    expect(() => policy.assertReady({ ...f.record, compatibility: { ...f.record.compatibility!,
      reportSha256: hashBrowserCompatibilityReport(withoutCdp) } }, withoutCdp))
      .toThrow(/INCOMPLETE_CAPABILITIES/);
  });
  it('denies doctored report contents even when metadata declares compatible', () => {
    const f = fixture();
    const changed = { ...f.trusted, result: { ...f.trusted.result, readiness: 'blocked' as const } };
    expect(() => policy.assertReady(f.record, changed)).toThrow(/REPORT_HASH_MISMATCH/);
  });
  it('warns about ephemeral profiles instead of denying their use', () => {
    const f = fixture();
    const ephemeral = { ...f.trusted, profileKind: 'ephemeral' as const };
    expect(policy.assess({ ...f.record, profileKind: 'ephemeral', compatibility: { ...f.record.compatibility!,
      reportSha256: hashBrowserCompatibilityReport(ephemeral) } }, ephemeral).warnings
      .some(w => w.code === 'EPHEMERAL_PROFILE_DATA_LOSS')).toBe(true);
  });
});
