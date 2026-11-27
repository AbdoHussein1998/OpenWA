import { Client, NoAuth } from 'whatsapp-web.js';
import { WwebjsLifecycle, type WwebjsLifecycleHost } from './wwebjs-lifecycle';
import type { BrowserProfileManager } from '../browser/browser-profile.manager';
import type { BrowserInterface } from '../browser/interfaces/browser.interface';
import type { BrowserManagedWhatsAppBinding } from '../browser/runtime/browser-managed-whatsapp-binding';
import type { BrowserOwnedManagedWhatsAppSessionFactory, OwnedManagedWhatsAppSession } from '../browser/runtime/browser-owned-managed-whatsapp-session';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';

const ref = Object.freeze({ origin: 'installed-package' as const, providerId: 'obscura',
  version: '1.2.3', artifactSha256: 'a'.repeat(64) });
const descriptor = Object.freeze({ reference: ref, displayName: 'Obscura', runtimeKind: 'managed-cdp' as const,
  profileKind: 'isolated-volume' as const, supportedPlatforms: [], declaredCapabilities: [] });
const endpoint = 'ws://127.0.0.1:9876/devtools/browser/1234567890123456';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(factoryOpen?: (input: any) => Promise<OwnedManagedWhatsAppSession<Client>>) {
  const events: string[] = [];
  const manager = {
    getProfilePath: jest.fn(() => { throw new Error('legacy profile path accessed'); }),
    ensureProfile: jest.fn(() => { throw new Error('legacy profile prepared'); }),
    acquireProfileLease: jest.fn(() => { throw new Error('legacy profile leased'); }),
  } as unknown as BrowserProfileManager;
  const browser: BrowserInterface = {
    type: 'brave', resolveExecutablePath: async () => '/usr/bin/brave',
    getBrowserSpecificArgs: () => [], matchesExecutable: () => true,
  };
  const clients: Client[] = [];
  const close = jest.fn(async () => {
    events.push('verified-stop');
    return { verifiedStopped: true as const, leaseReleased: true as const };
  });
  const factory = {
    open: jest.fn(factoryOpen ?? (async (input: any) => {
      const client: Client = input.createClient({ browserWSEndpoint: endpoint, protocolTimeout: 35_000 });
      clients.push(client);
      return {
        client, connection: { browserWSEndpoint: endpoint }, browserPid: 1234,
        warnings: [{ checkId: 'indexeddb-persistence', code: 'INDEXEDDB_NOT_PERSISTENT',
          consequence: 'May require another QR scan' }],
        initialize: async () => { events.push('initialize'); await client.initialize(); }, close,
      };
    })),
  } as unknown as BrowserOwnedManagedWhatsAppSessionFactory;
  const binding: BrowserManagedWhatsAppBinding = { factory, descriptor, reference: ref };
  const host = {
    logger: { event: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    config: { sessionId: 'session', sessionDataPath: '/sessions', managedCdp: binding,
      puppeteer: { protocolTimeoutMs: 35_000 } },
    getCallbacks: () => ({}), emitState: jest.fn(),
    scheduleAuthReconcile: jest.fn(), clearAuthReconcile: jest.fn(),
    scheduleReadyReconcile: jest.fn(), clearReadyReconcile: jest.fn(),
    startOnboardingWatcher: jest.fn(), clearOnboardingWatcher: jest.fn(),
    clearLiveCalls: jest.fn(), closeInboundMedia: jest.fn(), attachDomainEvents: jest.fn(),
  } as unknown as WwebjsLifecycleHost;
  const lifecycle = new WwebjsLifecycle(host, manager, browser);
  const attempt = () => (lifecycle as any).runInitAttempt([], 60_000, undefined, null) as Promise<void>;
  return { lifecycle, host, manager, factory, clients, events, close, attempt };
}

describe('I5e: managed-CDP WhatsApp lifecycle selection', () => {
  let initialize: jest.SpyInstance;
  beforeEach(() => { initialize = jest.spyOn(Client.prototype, 'initialize').mockResolvedValue(undefined); });
  afterEach(() => { initialize.mockRestore(); });

  it('connects whatsapp-web.js using only the owned CDP URL and warns about IndexedDB', async () => {
    const h = fixture();
    await h.attempt();
    expect(h.clients).toHaveLength(1);
    const options = h.clients[0].options.puppeteer;
    expect(options).toMatchObject({ browserWSEndpoint: endpoint, protocolTimeout: 35_000 });
    expect(options).not.toHaveProperty('executablePath');
    expect(options).not.toHaveProperty('args');
    expect(h.clients[0].options.authTimeoutMs).toBe(60_000);
    expect(h.host.logger.warn).toHaveBeenCalledWith('Managed browser optional capability warning',
      expect.objectContaining({ code: 'INDEXEDDB_NOT_PERSISTENT' }));
    expect(h.manager.acquireProfileLease).not.toHaveBeenCalled();
    await h.lifecycle.destroy();
    expect(h.close).toHaveBeenCalledTimes(1);
    expect(h.lifecycle.client).toBeNull();
  });

  it('awaits a pending native launch during destroy and refuses late client initialization', async () => {
    const opened = deferred<OwnedManagedWhatsAppSession<Client>>();
    const h = fixture(() => opened.promise);
    const starting = h.attempt();
    const stopping = h.lifecycle.forceDestroy();
    const client = new Client({ authStrategy: new NoAuth(), puppeteer: { browserWSEndpoint: endpoint } });
    const close = jest.fn(async () => ({ verifiedStopped: true as const, leaseReleased: true as const }));
    opened.resolve({ client, connection: { browserWSEndpoint: endpoint }, browserPid: 1234,
      warnings: [], initialize: jest.fn(async () => {}), close });
    await Promise.all([starting, stopping]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(initialize).not.toHaveBeenCalled();
    expect(h.lifecycle.getStatus()).toBe(EngineStatus.DISCONNECTED);
    expect(h.lifecycle.client).toBeNull();
  });

  it('ignores a late Client initialization after concurrent managed shutdown', async () => {
    const initializing = deferred<void>();
    const close = jest.fn(async () => ({ verifiedStopped: true as const, leaseReleased: true as const }));
    const h = fixture(async (input: any) => {
      const client = input.createClient({ browserWSEndpoint: endpoint });
      return { client, connection: { browserWSEndpoint: endpoint }, browserPid: 1234,
        warnings: [], initialize: () => initializing.promise, close };
    });
    const starting = h.attempt();
    await Promise.resolve();
    await Promise.resolve();
    const shuttingDown = h.lifecycle.forceDestroy();
    initializing.resolve();
    await Promise.all([starting, shuttingDown]);
    expect(h.lifecycle.client).toBeNull();
    expect(h.lifecycle.getStatus()).toBe(EngineStatus.DISCONNECTED);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('retains the owned session on unverified stop, and permits an explicit forceDestroy retry', async () => {
    const h = fixture();
    await h.attempt();
    (h.close as jest.Mock).mockRejectedValueOnce(new Error('process still alive'));
    await expect(h.lifecycle.disconnect()).rejects.toThrow('process still alive');
    expect(h.lifecycle.client).toBe(h.clients[0]);
    await h.lifecycle.forceDestroy();
    expect(h.close).toHaveBeenCalledTimes(2);
    expect(h.lifecycle.client).toBeNull();
  });

  it('retains the exact managed runtime until proxy retirement confirms exit and lease release', async () => {
    const h = fixture();
    expect(h.lifecycle.captureBrowserProxyRetirement()).toBeUndefined();
    await h.attempt();
    const retirement = h.lifecycle.captureBrowserProxyRetirement()!;
    expect(retirement.attemptId).toMatch(/^managed-cdp:/);
    (h.close as jest.Mock).mockResolvedValueOnce({ verifiedStopped: true, leaseReleased: false });
    await expect(retirement.retire()).rejects.toThrow('MANAGED_CDP_STOP_UNVERIFIED');
    expect(h.lifecycle.client).toBe(h.clients[0]);

    const retry = h.lifecycle.captureBrowserProxyRetirement()!;
    expect(retry.attemptId).toBe(retirement.attemptId);
    await retry.retire();
    expect(h.lifecycle.client).toBeNull();
    await h.lifecycle.captureBrowserProxyRetirement()!.retire();
    expect(h.close).toHaveBeenCalledTimes(2);
    expect(h.manager.acquireProfileLease).not.toHaveBeenCalled();
  });

  it('refuses a captured proxy retirement if the managed client was already detached', async () => {
    const h = fixture();
    await h.attempt();
    const retirement = h.lifecycle.captureBrowserProxyRetirement()!;
    await h.lifecycle.destroy();
    await expect(retirement.retire()).rejects.toThrow('BROWSER_PROXY_STOP_UNVERIFIED');
    expect(h.close).toHaveBeenCalledTimes(1);
  });

  it('refuses proxy-configured managed CDP rather than leaking traffic through the host', async () => {
    const h = fixture();
    (h.host.config as any).proxy = { url: 'http://127.0.0.1:8888', type: 'http' };
    await expect(h.attempt()).rejects.toThrow('MANAGED_CDP_PROXY_ROUTING_UNSUPPORTED');
    expect(h.factory.open).not.toHaveBeenCalled();
  });

  it('stops verified native ownership even when WhatsApp unlink rejects', async () => {
    const h = fixture();
    await h.attempt();
    const logout = jest.spyOn(h.clients[0], 'logout').mockRejectedValue(new Error('WA logout failed'));
    await expect(h.lifecycle.logout()).rejects.toThrow('WA logout failed');
    expect(logout).toHaveBeenCalledTimes(1);
    expect(h.close).toHaveBeenCalledTimes(1);
    expect(h.lifecycle.client).toBeNull();
    logout.mockRestore();
  });
});
