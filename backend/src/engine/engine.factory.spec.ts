import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { EngineFactory } from './engine.factory';
import { EngineModule } from './engine.module';
import { ENGINE_PROVIDERS, EngineProviderCatalog } from './engine-provider-catalog.service';
import { normalizeLegacyNetwork } from './network/effective-network-config';
import { PluginLoaderService, PluginType } from '../core/plugins';
import { WhatsAppWebJsAdapter } from './adapters/whatsapp-web-js.adapter';
import { BaileysAdapter } from './adapters/baileys.adapter';
import { BaileysStoredMessage } from './adapters/baileys-stored-message.entity';
import { LidMapping } from './identity/lid-mapping.entity';
import { BrowserManager } from './browser/browser.manager';
import { BrowserSelectionService } from './browser/browser-selection.service';
import { BrowserProfileManager } from './browser/browser-profile.manager';
import { BrowserV2RuntimeSelector } from './browser/runtime/browser-v2-runtime-selector';
import { BROWSER_PACKAGE_STORE, FilesystemBrowserPackageStore } from './browser/package-store';
import { WhatsAppWebJsPlugin } from './builtin/whatsapp-web-js';
import { BaileysPlugin } from './builtin/baileys';
import { BrowserIsolatedVolumeAllocator } from './browser/runtime/browser-isolated-volume-allocator';
import { BrowserInstalledProfileLeaseManager } from './browser/runtime/browser-installed-profile-lease';
import type { EngineProvider } from './interfaces/engine-provider.interface';
import type { IWhatsAppEngine } from './interfaces/whatsapp-engine.interface';

const fakeEngine = {} as IWhatsAppEngine;
class EngineTestConfigModule {}

function thirdProvider(): EngineProvider {
  return {
    type: PluginType.ENGINE,
    manifest: { id: 'third-provider', name: 'Test provider', version: '1.0.0', type: PluginType.ENGINE,
      description: 'Fixture', main: 'index' },
    create: jest.fn().mockReturnValue(fakeEngine),
    createEngine: jest.fn(),
    getFeatures: () => [],
    getEngineLibrary: () => ({ name: 'test', version: '1', secret: 'internal' }),
    recoverRuntime: async () => ({ status: 'unsupported' }),
    authStorage: { reservePurge: () => ({ directories: [], assertSafe: async () => {}, release: () => {} }) },
  };
}

function stubLoader() {
  const registrations = new Map<string, { instance: EngineProvider; config: Record<string, unknown> }>();
  const enabled = new Set<string>();
  return {
    registerBuiltInPlugin: jest.fn((manifest: EngineProvider['manifest'], instance: EngineProvider, config: Record<string, unknown>) =>
      registrations.set(manifest.id, { instance, config })),
    enablePlugin: jest.fn(async (id: string) => { enabled.add(id); }),
    getPlugin: jest.fn((id: string) => registrations.get(id)),
    isPluginEnabled: jest.fn((id: string) => enabled.has(id)),
  };
}

function makeFactory(engineId: string, settings: Record<string, unknown>) {
  const registry = new BrowserManager();
  const selection = new BrowserSelectionService(registry);
  const wwjs = new WhatsAppWebJsPlugin(settings, undefined, registry, selection);
  const baileys = new BaileysPlugin(undefined, settings);
  const loader = stubLoader();
  const config = new ConfigService({ engine: { ...settings, type: engineId } });
  const selector = { initialize: jest.fn().mockResolvedValue(undefined) } as unknown as BrowserV2RuntimeSelector;
  const factory = new EngineFactory(config, loader as unknown as PluginLoaderService,
    new EngineProviderCatalog([wwjs, baileys]), selector);
  return { factory, loader, registry, wwjs, baileys };
}

describe('EngineFactory', () => {
  let root: string;
  let settings: Record<string, unknown>;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-factory-'));
    settings = { sessionDataPath: path.join(root, 'sessions'), baileys: { authDir: path.join(root, 'baileys') },
      browser: { type: 'chromium', profileBasePath: path.join(root, 'profiles') } };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it.each(['whatsapp-web.js', 'baileys'])('constructs only the configured provider (%s)', async id => {
    const loader = stubLoader();
    const module = await Test.createTestingModule({
      imports: [EngineModule, {
        module: EngineTestConfigModule,
        global: true,
        providers: [
          { provide: ConfigService, useValue: new ConfigService({ engine: { ...settings, type: id } }) },
          { provide: PluginLoaderService, useValue: loader },
        ],
        exports: [ConfigService, PluginLoaderService],
      }],
    })
      .overrideProvider(BROWSER_PACKAGE_STORE).useValue(new FilesystemBrowserPackageStore({
        root: path.join(root, 'packages'), clusterMode: false,
      }))
      .overrideProvider(getRepositoryToken(BaileysStoredMessage, 'data')).useValue({})
      .overrideProvider(getRepositoryToken(LidMapping, 'data')).useValue({})
      .compile();
    try {
      const factory = module.get(EngineFactory);
      await module.init();
      const wwjs = loader.getPlugin('whatsapp-web.js')!.instance;
      const baileys = loader.getPlugin('baileys')!.instance;
      const createWwebjs = jest.spyOn(wwjs, 'create');
      const createBaileys = jest.spyOn(baileys, 'create');
      const active = id === 'baileys' ? createBaileys : createWwebjs;
      const inactive = id === 'baileys' ? createWwebjs : createBaileys;
      const auth = id === 'baileys' ? path.join(root, 'baileys', 'alice') : path.join(root, 'sessions', 'session-alice');
      const inactiveAuth = id === 'baileys' ? path.join(root, 'sessions') : path.join(root, 'baileys');
      fs.mkdirSync(auth, { recursive: true, mode: 0o755 });
      expect(loader.enablePlugin.mock.calls).toEqual([[id]]);
      expect(loader.registerBuiltInPlugin).toHaveBeenCalledWith(expect.objectContaining({ id }), expect.anything(),
        expect.objectContaining(settings));
      const adapter = factory.create({ sessionId: 'alice', dbSessionId: 'uuid' });
      expect(adapter).toBeInstanceOf(id === 'baileys' ? BaileysAdapter : WhatsAppWebJsAdapter);
      expect(active).toHaveBeenCalledTimes(1);
      expect(inactive).not.toHaveBeenCalled();
      expect(fs.existsSync(inactiveAuth)).toBe(false);
      if (process.platform !== 'win32') expect(fs.statSync(auth).mode & 0o777).toBe(0o700);
      expect(factory.getAvailableEngines().filter(engine => engine.enabled).map(engine => engine.id)).toEqual([id]);
    } finally {
      await module.close();
    }
  });

  it('selects a third provider through Nest DI and refuses its unsupported proxy/recovery operations', async () => {
    const provider = thirdProvider();
    const loader = stubLoader();
    const module = await Test.createTestingModule({ providers: [
      EngineFactory, EngineProviderCatalog,
      { provide: ConfigService, useValue: new ConfigService({ engine: { type: provider.manifest.id } }) },
      { provide: ENGINE_PROVIDERS, useValue: [provider] },
      { provide: PluginLoaderService, useValue: loader },
      { provide: BrowserV2RuntimeSelector, useValue: { initialize: jest.fn() } },
    ] }).compile();
    try {
      await module.init();
      const factory = module.get(EngineFactory);
      expect(factory.create({ sessionId: 'alice', dbSessionId: 'uuid' })).toBe(fakeEngine);
      expect(provider.create).toHaveBeenCalledWith({
        sessionId: 'alice', dbSessionId: 'uuid', network: { mode: 'direct' }, assertRouteCurrent: undefined,
      });
      expect(() => factory.create({ sessionId: 'alice', dbSessionId: 'uuid', proxyUrl: 'http://fixture:8080' }))
        .toThrow('PROXY_ROUTING_UNSUPPORTED');
      expect(() => factory.readProxyAllocationRuntime()).toThrow('PROXY_ENGINE_UNSUPPORTED');
      await expect(provider.recoverRuntime({ id: 'attempt', sessionId: 'uuid', ownerId: 'owner', incarnation: 'prior',
        providerId: provider.manifest.id, lifecycleGeneration: 1, containmentIdentity: 'fixture' }))
        .resolves.toEqual({ status: 'unsupported' });
      expect(factory.getAvailableEngines()).toEqual([{
        id: provider.manifest.id, name: 'Test provider', enabled: true, features: [], library: { name: 'test', version: '1' },
      }]);
    } finally {
      await module.close();
    }
  });

  it('rejects unknown, malformed and duplicate registrations', () => {
    expect(() => makeFactory('bailys', settings)).toThrow(/ENGINE_TYPE.*bailys/);
    expect(() => new EngineProviderCatalog([thirdProvider(), thirdProvider()])).toThrow(/Duplicate/);
    expect(() => new EngineProviderCatalog([{ ...thirdProvider(), create: undefined } as unknown as EngineProvider]))
      .toThrow(/Invalid/);
  });

  it('fails closed when activation fails or a loader entry is substituted', async () => {
    const { factory, loader } = makeFactory('whatsapp-web.js', settings);
    loader.enablePlugin.mockRejectedValueOnce(new Error('activation failed'));
    await expect(factory.onModuleInit()).rejects.toThrow('activation failed');
    expect(() => factory.create({ sessionId: 'alice', dbSessionId: 'uuid' })).toThrow(/unavailable/);
    await factory.onModuleInit();
    loader.getPlugin.mockReturnValue({ instance: thirdProvider(), config: {} });
    expect(() => factory.create({ sessionId: 'alice', dbSessionId: 'uuid' })).toThrow(/unavailable/);
    expect(() => factory.readProxyAllocationRuntime()).toThrow(/unavailable/);
  });

  it('passes a resolved route and admission callback without accepting legacy input alongside it', async () => {
    const { factory, wwjs } = makeFactory('whatsapp-web.js', settings);
    const create = jest.spyOn(wwjs, 'create');
    await factory.onModuleInit();
    const network = normalizeLegacyNetwork({ proxyUrl: 'http://fixture:8080' });
    const assertRouteCurrent = jest.fn().mockResolvedValue(undefined);
    const options = { sessionId: 'alice', dbSessionId: 'uuid', network, assertRouteCurrent };
    factory.create(options);
    expect(create).toHaveBeenCalledWith(options);
    expect(() => factory.create({ ...options, proxyUrl: 'http://fixture:8080' })).toThrow('PROXY_CONFIGURATION_INVALID');
    expect(() => factory.create({ ...options, sessionId: '../alice' })).toThrow(/unsafe session name/i);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('rejects unsupported browser selection before preparing the auth directory', async () => {
    const { factory } = makeFactory('whatsapp-web.js', { ...settings, browser: { type: 'invalid-driver' } });
    await factory.onModuleInit();
    expect(() => factory.create({ sessionId: 'alice', dbSessionId: 'uuid' })).toThrow(/Unsupported browser type/);
    expect(fs.existsSync(path.join(root, 'sessions'))).toBe(false);
  });

  it('checks read-only browser allocation identity against browser registry generation', async () => {
    const { factory, registry, wwjs } = makeFactory('whatsapp-web.js', settings);
    const create = jest.spyOn(wwjs, 'create');
    await factory.onModuleInit();
    const snapshot = factory.readProxyAllocationRuntime();
    expect(snapshot).toMatchObject({ engine: 'whatsapp-web.js', instance: wwjs, runtimeKind: 'chromium-direct' });
    expect(snapshot.key).toContain('chromium');
    expect(create).not.toHaveBeenCalled();
    registry.reloadInstalled();
    expect(factory.readProxyAllocationRuntime().key).not.toBe(snapshot.key);
  });

  describe('purgeSessionData (delete fully removes on-disk auth, keyed by session name)', () => {
    let tmpRoot: string;

    beforeEach(() => {
      tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-purge-'));
    });
    afterEach(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    // Both auth-dir shapes live under tmpRoot so the tests are hermetic regardless of CWD.
    const buildBothDirFactory = (engineType: string) => {
      const sessionDataPath = path.join(tmpRoot, 'sessions');
      const authDir = path.join(tmpRoot, 'baileys');
      const { factory } = makeFactory(engineType, {
        sessionDataPath, baileys: { authDir }, browser: { profileBasePath: path.join(tmpRoot, 'profiles') },
      });
      return { factory, wwjsDir: path.join(sessionDataPath, 'session-alice'), baileysDir: path.join(authDir, 'alice') };
    };

    it.each(['whatsapp-web.js', 'baileys'])(
      "removes BOTH engines' auth dirs when the active engine is %s (engine-switch residue)",
      async engineType => {
        const { factory, wwjsDir, baileysDir } = buildBothDirFactory(engineType);
        fs.mkdirSync(wwjsDir, { recursive: true });
        fs.mkdirSync(baileysDir, { recursive: true });
        fs.writeFileSync(path.join(wwjsDir, 'creds.json'), '{}');
        fs.writeFileSync(path.join(baileysDir, 'creds.json'), '{}');

        await factory.purgeSessionData('alice');

        expect(fs.existsSync(wwjsDir)).toBe(false);
        expect(fs.existsSync(baileysDir)).toBe(false);
      },
    );

    it('purges the healthy dirs but reports a failure if any credential dir remains', async () => {
      const { factory, wwjsDir, baileysDir } = buildBothDirFactory('baileys');
      fs.mkdirSync(wwjsDir, { recursive: true });
      fs.mkdirSync(baileysDir, { recursive: true });

      const realRm = fs.promises.rm.bind(fs.promises);
      const spy = jest
        .spyOn(fs.promises, 'rm')
        .mockImplementation(async (...args: Parameters<typeof fs.promises.rm>) => {
          if (String(args[0]) === baileysDir) throw new Error('EIO: simulated disk failure');
          return realRm(...args);
        });
      try {
        await expect(factory.purgeSessionData('alice')).rejects.toThrow('Credential purge incomplete');
      } finally {
        spy.mockRestore();
      }

      // The healthy engine's purge still ran; the failed one remains, so DELETE must not free its name.
      expect(fs.existsSync(wwjsDir)).toBe(false);
      expect(fs.existsSync(baileysDir)).toBe(true);
    });

    it('is a no-op (no throw) when neither auth dir exists', async () => {
      const { factory } = buildBothDirFactory('baileys');
      await expect(factory.purgeSessionData('never-linked')).resolves.toBeUndefined();
    });

    it('fences purge when the loader registry points at a substituted provider', async () => {
      const { factory, loader } = makeFactory('baileys', settings);
      await factory.onModuleInit();
      const credentialDir = path.join(root, 'baileys', 'alice');
      fs.mkdirSync(credentialDir, { recursive: true });
      loader.getPlugin.mockReturnValue({ instance: thirdProvider(), config: {} });
      await expect(factory.purgeSessionData('alice')).rejects.toThrow(/cannot verify provider/);
      expect(fs.existsSync(credentialDir)).toBe(true);
    });

    it('uses the plugin effective profile root for purge when it overrides ConfigService', async () => {
      const registeredRoot = path.join(tmpRoot, 'registered-profiles');
      const effectiveRoot = path.join(tmpRoot, 'effective-profiles');
      const { factory, wwjs, loader } = makeFactory('baileys', {
        sessionDataPath: path.join(tmpRoot, 'sessions'),
        baileys: { authDir: path.join(tmpRoot, 'baileys') },
        browser: { profileBasePath: registeredRoot },
      });
      // The inactive provider has never received onLoad. The registry still holds its persisted override.
      loader.getPlugin.mockImplementation(id => id === 'whatsapp-web.js'
        ? { instance: wwjs, config: { browser: { profileBasePath: effectiveRoot } } }
        : undefined);
      const actualProfile = path.join(effectiveRoot, 'alice');
      fs.mkdirSync(actualProfile, { recursive: true });
      fs.writeFileSync(path.join(actualProfile, 'credentials'), 'test');
      await factory.purgeSessionData('alice');
      expect(fs.existsSync(actualProfile)).toBe(false);
    });

    it('refuses to delete credentials while another browser profile lease exists', async () => {
      const { factory, wwjsDir, baileysDir } = buildBothDirFactory('whatsapp-web.js');
      fs.mkdirSync(wwjsDir, { recursive: true });
      fs.mkdirSync(baileysDir, { recursive: true });
      const lockPath = path.join(tmpRoot, 'profiles', '.openwa-profile-locks', 'alice');
      fs.mkdirSync(lockPath, { recursive: true });

      await expect(factory.purgeSessionData('alice')).rejects.toThrow(/ownership lock/);
      expect(fs.existsSync(wwjsDir)).toBe(true);
      expect(fs.existsSync(baileysDir)).toBe(true);
    });

    it('refuses all credential deletion when process ownership cannot be verified', async () => {
      const { factory, wwjsDir, baileysDir } = buildBothDirFactory('whatsapp-web.js');
      fs.mkdirSync(wwjsDir, { recursive: true });
      fs.mkdirSync(baileysDir, { recursive: true });
      const spy = jest.spyOn(BrowserProfileManager.prototype, 'assertNoConflictingBrowserProcesses')
        .mockRejectedValue(new Error('BROWSER_ORPHAN_RECOVERY_UNSAFE: unmarked browser uses profile'));
      try {
        await expect(factory.purgeSessionData('alice')).rejects.toThrow(/unmarked browser/);
      } finally {
        spy.mockRestore();
      }
      expect(fs.existsSync(wwjsDir)).toBe(true);
      expect(fs.existsSync(baileysDir)).toBe(true);
    });

    it('purges managed historical volumes only after their exclusive leases are available', async () => {
      const { factory, wwjsDir } = buildBothDirFactory('whatsapp-web.js');
      const root = path.join(tmpRoot, 'managed');
      const prior = process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT;
      process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT = root;
      const reference = { providerId: 'old-browser', version: '1.0.0', origin: 'installed-package' as const,
        artifactSha256: 'a'.repeat(64) };
      const allocator = new BrowserIsolatedVolumeAllocator(root);
      const managed = allocator.allocate('alice', reference).storagePath!;
      fs.mkdirSync(managed, { recursive: true });
      fs.mkdirSync(wwjsDir, { recursive: true });
      try {
        const lease = await new BrowserInstalledProfileLeaseManager(allocator).acquire('alice', reference);
        try {
          await expect(factory.purgeSessionData('alice')).rejects.toThrow('MANAGED_PROFILE_LEASE_BUSY_OR_RECOVERY_REQUIRED');
          expect(fs.existsSync(wwjsDir)).toBe(true);
          expect(fs.existsSync(managed)).toBe(true);
        } finally { await lease.releaseIfNoLaunch(); }
        await factory.purgeSessionData('alice');
        expect(fs.existsSync(wwjsDir)).toBe(false);
        expect(fs.existsSync(managed)).toBe(false);
      } finally {
        if (prior === undefined) delete process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT;
        else process.env.BROWSER_PLUGIN_DURABLE_PROFILE_ROOT = prior;
      }
    });

    it('refuses to purge an unsafe session name (no rm on a traversal path)', async () => {
      // A sibling that a '../' name would resolve to — it must survive the refused purge.
      const sibling = path.join(tmpRoot, 'baileys-evil');
      fs.mkdirSync(sibling, { recursive: true });

      const { factory } = buildBothDirFactory('baileys');
      await expect(factory.purgeSessionData('../baileys-evil')).rejects.toThrow('unsafe session name');

      expect(fs.existsSync(sibling)).toBe(true);
    });
  });
});
