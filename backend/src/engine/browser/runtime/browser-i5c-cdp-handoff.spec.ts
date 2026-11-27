import * as assert from 'node:assert/strict';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { BrowserInstalledManagedCdpProvider } from './browser-installed-managed-cdp-provider';
import { BrowserRuntimeCoordinator } from '../browser-runtime-coordinator';
import { BrowserIsolatedVolumeAllocator } from './browser-isolated-volume-allocator';
import { BrowserManagedCdpWhatsAppHandoff, type ManagedCdpSessionLauncher, type ManagedCdpTrustReader } from './browser-managed-cdp-whatsapp-handoff';
import type { InstalledBrowserReference, BrowserPackageRecord } from '../package-store/browser-package-metadata';
import type { BrowserProviderDescriptor } from '../contracts/browser-provider-descriptor';

const reference: InstalledBrowserReference = { origin: 'installed-package', providerId: 'obscura',
  version: '1.2.3', artifactSha256: 'a'.repeat(64) };
const descriptor: BrowserProviderDescriptor = { reference, runtimeKind: 'managed-cdp',
  profileKind: 'isolated-volume', displayName: 'Obscura', declaredCapabilities: [], supportedPlatforms: [] };
const record: BrowserPackageRecord = { schemaVersion: 2, reference, runtimeKind: 'managed-cdp',
  profileKind: 'isolated-volume', state: 'compatible', revision: 7, installDirectory: '/verified',
  availabilityProbeId: 'test-probe', compatibility: { verifierVersion: 'i4',
    reportSha256: 'f'.repeat(64), checkedAt: '2026-11-23T10:00:00Z' },
  createdAt: '2026-11-23T10:00:00Z', updatedAt: '2026-11-23T10:00:00Z' };
function fixture(admission?: (reference: InstalledBrowserReference, warnings: readonly { code: string }[]) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-i5c-'));
  const volumes = new BrowserIsolatedVolumeAllocator(root);
  const profile = volumes.allocate('session-a', reference).storagePath!;
  let current = record;
  let trust = true;
  let starts = 0, stops = 0, alive = true;
  let ownsCdp = true;
  let endpoint = 'ws://127.0.0.1:9333/devtools/browser/abcdef0123456789';
  const lease = { sessionId: 'session-a', ownerToken: 'a-owned-token', profileIdentity: profile,
    assertCurrent: async () => { if (!alive) throw new Error('LEASE_LOST'); } };
  const packages = { get: async () => current };
  const readiness = { view: async (passed: BrowserPackageRecord) => ({
    status: trust ? 'ready-with-warnings' as const : 'blocked' as const,
    securityReadiness: trust, artifactSha256: passed.reference.artifactSha256,
    providerId: passed.reference.providerId, version: passed.reference.version,
    trustedReportAvailable: trust,
    warnings: [{ checkId: 'indexeddb-persistence', code: 'INDEXEDDB_NOT_PERSISTENT',
      consequence: 'Re-pairing may be required', status: 'unsupported' as const }],
  }) } as unknown as ManagedCdpTrustReader;
  const launcher = { launchForOwnedSession: async () => {
    starts++;
    return { reference, identity: { sessionId: lease.sessionId, ownerToken: lease.ownerToken,
      profileIdentity: lease.profileIdentity, runtimeKind: 'managed-cdp' as const,
      browser: { pid: 9876, birthId: 'birth', commandLine: 'browser' } },
    connection: { browserWSEndpoint: endpoint },
    report: { browserVersion: 'fake', pageEvaluation: true, navigation: true, targetClosed: true },
    assertCdpOwned: async () => { if (!ownsCdp) throw new Error('CDP_OWNERSHIP_LOST'); },
    stopAndVerify: async () => { stops++; }, };
  } } as unknown as ManagedCdpSessionLauncher;
  const service = new BrowserManagedCdpWhatsAppHandoff(packages, readiness, launcher, volumes, admission);
  return { root, profile, lease, service, volumes, get starts() { return starts; }, get stops() { return stops; },
    setTrust: (x: boolean) => { trust = x; }, setCurrent: (x: BrowserPackageRecord) => { current = x; },
    setCdpOwnership: (x: boolean) => { ownsCdp = x; },
    setEndpoint: (x: string) => { endpoint = x; }, setLease: (x: boolean) => { alive = x; } };
}

describe('I5c WhatsApp managed-CDP handoff', () => {
  it('allows unsupported IndexedDB with a warning and pinned private Puppeteer endpoint', async () => {
    const f = fixture();
    try {
      const handoff = await f.service.open({ descriptor, reference, lease: f.lease, protocolTimeoutMs: 9000 });
      assert.deepEqual(handoff.puppeteer, {
        browserWSEndpoint: 'ws://127.0.0.1:9333/devtools/browser/abcdef0123456789', protocolTimeout: 9000,
      });
      assert.equal(handoff.warnings[0].checkId, 'indexeddb-persistence');
      assert.equal(handoff.browserPid, 9876);
      await handoff.stopAndVerify();
      assert.equal(f.starts, 1);
      assert.equal(f.stops, 1);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });
  it('refuses to hand off an endpoint whose listener ownership is lost', async () => {
    const f = fixture();
    try {
      f.setCdpOwnership(false);
      await assert.rejects(f.service.open({ descriptor, reference, lease: f.lease }), /CDP_OWNERSHIP_LOST/);
      assert.equal(f.starts, 1); assert.equal(f.stops, 1);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });
  it('checks production policy both before launch and before handing off the connection', async () => {
    let checks = 0;
    const f = fixture(async (_ref, warnings) => {
      assert.equal(warnings[0].code, 'INDEXEDDB_NOT_PERSISTENT');
      if (++checks === 2) throw new Error('PRODUCTION_POLICY_CHANGED');
    });
    try {
      await assert.rejects(f.service.open({ descriptor, reference, lease: f.lease }), /PRODUCTION_POLICY_CHANGED/);
      assert.equal(checks, 2);
      assert.equal(f.starts, 1);
      assert.equal(f.stops, 1);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });
  it('does not launch if production policy denies admission', async () => {
    const f = fixture(async () => { throw new Error('PRODUCTION_POLICY_DENIED'); });
    try {
      await assert.rejects(f.service.open({ descriptor, reference, lease: f.lease }), /PRODUCTION_POLICY_DENIED/);
      assert.equal(f.starts, 0);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });
  it('rejects a corrupt store returning another provider or another version', async () => {
    const f = fixture(); try {
      f.setCurrent({ ...record, reference: { ...reference, providerId: 'other-provider' } });
      await assert.rejects(f.service.open({ descriptor, reference, lease: f.lease }),
        (e: any) => e.code === 'PROVIDER_VERSION_NOT_ATTESTED');
      f.setCurrent({ ...record, reference: { ...reference, version: '2.0.0' } });
      await assert.rejects(f.service.open({ descriptor, reference, lease: f.lease }),
        (e: any) => e.code === 'PROVIDER_VERSION_NOT_ATTESTED');
      assert.equal(f.starts, 0);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });
  it('rejects security-untrusted versions before starting a process', async () => {
    const f = fixture(); try {
      f.setTrust(false);
      await assert.rejects(f.service.open({ descriptor, reference, lease: f.lease }),
        (e: any) => e.code === 'TRUSTED_RUNTIME_READINESS_REQUIRED');
      assert.equal(f.starts, 0);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });
  it('rejects exact-version mismatches and stale leases before starting', async () => {
    const f = fixture(); try {
      await assert.rejects(f.service.open({ descriptor, reference: { ...reference, version: '1.2.4' }, lease: f.lease }),
        (e: any) => e.code === 'PROVIDER_PIN_MISMATCH');
      f.setLease(false);
      await assert.rejects(f.service.open({ descriptor, reference, lease: f.lease }), /LEASE_LOST/);
      assert.equal(f.starts, 0);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });
  it('rejects an invalid external endpoint and proves process stop before failure', async () => {
    const f = fixture(); try {
      f.setEndpoint('ws://0.0.0.0:9222/devtools/browser/abcdef0123456789');
      await assert.rejects(f.service.open({ descriptor, reference, lease: f.lease }));
      assert.equal(f.starts, 1); assert.equal(f.stops, 1);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });
  it('rejects a quarantined version before launching and validates protocol timeout', async () => {
    const f = fixture(); try {
      f.setCurrent({ ...record, state: 'quarantined' });
      await assert.rejects(f.service.open({ descriptor, reference, lease: f.lease }),
        (e: any) => e.code === 'PROVIDER_VERSION_NOT_ATTESTED');
      f.setCurrent(record);
      await assert.rejects(f.service.open({ descriptor, reference, lease: f.lease, protocolTimeoutMs: 0 }),
        (e: any) => e.code === 'PROTOCOL_TIMEOUT_INVALID');
      assert.equal(f.starts, 0);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });
  it('connects the managed provider through the coordinator without altering direct Puppeteer launch', async () => {
    const f = fixture(); try {
      const provider = new BrowserInstalledManagedCdpProvider(descriptor, f.service, f.volumes,
        (_id, _token) => f.lease.assertCurrent());
      const coordinator = new BrowserRuntimeCoordinator(provider);
      assert.throws(() => coordinator.assertDirectRuntimeSupported());
      const request = { sessionId: 'session-a', reference, ownerToken: f.lease.ownerToken,
        profile: { sessionId: 'session-a', reference, storagePath: f.profile,
          strategyKind: 'isolated-volume' as const, persistent: true }, headless: true };
      const prepared = await coordinator.prepareManagedLaunch(request);
      assert.equal(prepared.kind, 'managed-cdp');
      assert.ok(prepared.puppeteer.browserWSEndpoint.startsWith('ws://127.0.0.1:'));
      await prepared.stopAndVerify();
      assert.equal(f.starts, 1); assert.equal(f.stops, 1);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  it('rejects a provider-level mismatched lease token, package or volume before launch', async () => {
    const f = fixture(); try {
      const provider = new BrowserInstalledManagedCdpProvider(descriptor, f.service, f.volumes,
        (_id, token) => { if (token !== f.lease.ownerToken) throw new Error('LEASE_TOKEN_WRONG');
          return f.lease.assertCurrent(); });
      const request = { sessionId: 'session-a', reference, ownerToken: f.lease.ownerToken,
        profile: { sessionId: 'session-a', reference, storagePath: f.profile,
          strategyKind: 'isolated-volume' as const, persistent: true }, headless: true };
      await assert.rejects(provider.prepare({ ...request, profile: { ...request.profile, storagePath: '/other' } }),
        (e: any) => e.code === 'PROVIDER_PIN_MISMATCH');
      await assert.rejects(provider.prepare({ ...request, profile: { ...request.profile, reference: { ...reference, providerId: 'other' } } }),
        (e: any) => e.code === 'PROVIDER_PIN_MISMATCH');
      await assert.rejects(provider.prepare({ ...request, profile: { ...request.profile, persistent: false } }),
        (e: any) => e.code === 'PROVIDER_PIN_MISMATCH');
      await assert.rejects(provider.prepare({ ...request, ownerToken: 'other-owner' }), /LEASE_TOKEN_WRONG/);
      assert.equal(f.starts, 0);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });

  it('refuses a mismatched isolated-volume namespace', async () => {
    const f = fixture(); try {
      await assert.rejects(f.service.open({ descriptor, reference, lease: { ...f.lease, profileIdentity: '/foreign/profile' } }),
        (e: any) => e.code === 'PROFILE_NAMESPACE_MISMATCH');
      assert.equal(f.starts, 0);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  });
});
