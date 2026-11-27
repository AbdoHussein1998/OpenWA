import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserIsolatedVolumeAllocator } from './browser-isolated-volume-allocator';
import { BrowserInstalledProfileLeaseManager } from './browser-installed-profile-lease';
import { BrowserOwnedManagedWhatsAppSessionFactory } from './browser-owned-managed-whatsapp-session';
import type { BrowserProviderDescriptor } from '../contracts/browser-provider-descriptor';
import type { BrowserManagedCdpWhatsAppHandoff } from './browser-managed-cdp-whatsapp-handoff';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';

const REF: InstalledBrowserReference = { providerId: 'obscura', version: '0.2.7',
  origin: 'installed-package', artifactSha256: 'a'.repeat(64) };
const DESCRIPTOR: BrowserProviderDescriptor = { reference: REF, displayName: 'Obscura',
  runtimeKind: 'managed-cdp', profileKind: 'isolated-volume', declaredCapabilities: [],
  supportedPlatforms: [{ os: 'linux', arch: 'x64' }] };

describe('I5d managed browser + owned client composition', () => {
  let root: string;
  let leases: BrowserInstalledProfileLeaseManager;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'openwa-i5d-owned-'));
    leases = new BrowserInstalledProfileLeaseManager(new BrowserIsolatedVolumeAllocator(root));
  });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

  function bridge(actions: string[], stopFails = false): BrowserManagedCdpWhatsAppHandoff {
    return { open: async ({ lease }: any) => {
      await lease.markLaunchStarting?.();
      return {
        reference: REF, browserPid: 123, warnings: [{ checkId: 'INDEXEDDB', code: 'INDEXEDDB_MISSING',
          consequence: 'QR pairing may need to repeat' }],
        puppeteer: { browserWSEndpoint: 'ws://127.0.0.1:1234/devtools/browser/test' },
        isAlive: async () => true,
        stopAndVerify: async () => { actions.push('stop-and-verify'); if (stopFails) throw new Error('PROCESS_STILL_LIVE'); },
      };
    } } as unknown as BrowserManagedCdpWhatsAppHandoff;
  }

  it('creates an owned Client, keeps optional warnings, and releases only after verified stop', async () => {
    const actions: string[] = [];
    const factory = new BrowserOwnedManagedWhatsAppSessionFactory(leases, bridge(actions));
    const owned = await factory.open({ sessionId: 'sess-1', descriptor: DESCRIPTOR, reference: REF,
      createClient: (connection) => {
        expect(connection.browserWSEndpoint).toContain('127.0.0.1');
        return { initialize: async () => { actions.push('initialize'); }, destroy: async () => { actions.push('destroy'); } };
      },
    });
    expect(owned.warnings).toHaveLength(1);
    await owned.initialize();
    await owned.close();
    expect(actions[0]).toBe('initialize');
    expect(actions[1]).toBe('destroy');
    expect(actions[2]).toBe('stop-and-verify');
    const newLease = await leases.acquire('sess-1', REF);
    await newLease.releaseAfterVerifiedStop(async () => undefined);
  });

  it('preserves the lease if native stop verification fails', async () => {
    const factory = new BrowserOwnedManagedWhatsAppSessionFactory(leases, bridge([], true));
    const owned = await factory.open({ sessionId: 'sess-unsafe', descriptor: DESCRIPTOR,
      reference: REF, createClient: () => ({ initialize: async () => undefined,
        destroy: async () => undefined }) });
    await expect(owned.close()).rejects.toThrow('PROCESS_STILL_LIVE');
    await expect(leases.acquire('sess-unsafe', REF))
      .rejects.toThrow('V2_PROFILE_LEASE_BUSY_OR_RECOVERY_REQUIRED');
  });

  it('releases a lease if trusted readiness fails before any native spawn', async () => {
    const untrusted = { open: async () => { throw new Error('REPORT_EXPIRED'); } } as unknown as BrowserManagedCdpWhatsAppHandoff;
    const factory = new BrowserOwnedManagedWhatsAppSessionFactory(leases, untrusted);
    await expect(factory.open({ sessionId: 'sess-report', descriptor: DESCRIPTOR, reference: REF,
      createClient: () => ({ initialize: async () => undefined, destroy: async () => undefined }),
    })).rejects.toThrow('REPORT_EXPIRED');
    const next = await leases.acquire('sess-report', REF);
    await next.releaseIfNoLaunch();
  });

  it('retains a lease if a native launch may have occurred before opening failed', async () => {
    const uncertain = { open: async ({lease}: any) => {
      await lease.markLaunchStarting?.();
      throw new Error('CDP_ENDPOINT_UNVERIFIED');
    } } as unknown as BrowserManagedCdpWhatsAppHandoff;
    const factory = new BrowserOwnedManagedWhatsAppSessionFactory(leases, uncertain);
    await expect(factory.open({ sessionId: 'sess-uncertain', descriptor: DESCRIPTOR, reference: REF,
      createClient: () => ({ initialize: async () => undefined, destroy: async () => undefined }),
    })).rejects.toThrow('MANAGED_CDP_LAUNCH_OUTCOME_UNVERIFIED');
    await expect(leases.acquire('sess-uncertain', REF))
      .rejects.toThrow('V2_PROFILE_LEASE_BUSY_OR_RECOVERY_REQUIRED');
  });

  it('stops the native process before releasing when client construction throws', async () => {
    const actions: string[] = [];
    const factory = new BrowserOwnedManagedWhatsAppSessionFactory(leases, bridge(actions));
    await expect(factory.open({ sessionId: 'sess-bad-client', descriptor: DESCRIPTOR,
      reference: REF, createClient: () => { throw new Error('CLIENT_CONSTRUCTOR_FAILED'); } }))
      .rejects.toThrow('CLIENT_CONSTRUCTOR_FAILED');
    expect(actions[0]).toBe('stop-and-verify');
    const next = await leases.acquire('sess-bad-client', REF);
    await next.releaseAfterVerifiedStop(async () => undefined);
  });
});
