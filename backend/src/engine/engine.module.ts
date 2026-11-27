import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EngineFactory } from './engine.factory';
import { BaileysStoredMessage } from './adapters/baileys-stored-message.entity';
import { BaileysMessageStoreService } from './adapters/baileys-message-store.service';
import { LidMapping } from './identity/lid-mapping.entity';
import { LidMappingStoreService } from './identity/lid-mapping-store.service';
import { EngineRegistry } from './engine-registry.service';
import { BrowserManager } from './browser/browser.manager';
import { BrowserSelectionService } from './browser/browser-selection.service';
import { BrowserSwitchGate } from './browser/browser-switch-gate';
import { BROWSER_PACKAGE_STORE, FilesystemBrowserPackageStore } from './browser/package-store';
import { resolveBrowserPackageRoot } from './browser/package-store/browser-package-root';
import { BrowserManagedRuntimePlatform } from './browser/runtime/browser-managed-runtime-platform';
import { BrowserV2RuntimeSelector } from './browser/runtime/browser-v2-runtime-selector';
import { EngineProviderCatalog, ENGINE_PROVIDERS } from './engine-provider-catalog.service';
import { BaileysPlugin } from './builtin/baileys';
import { WhatsAppWebJsPlugin } from './builtin/whatsapp-web-js';
import type { EngineProvider } from './interfaces/engine-provider.interface';

const engineProviders = {
  provide: ENGINE_PROVIDERS,
  inject: [ConfigService, BaileysMessageStoreService, LidMappingStoreService, BrowserManager,
    BrowserSelectionService, BrowserV2RuntimeSelector],
  useFactory: (config: ConfigService, messages: BaileysMessageStoreService, lids: LidMappingStoreService,
    browsers: BrowserManager, selection: BrowserSelectionService, selector: BrowserV2RuntimeSelector): EngineProvider[] => {
    const settings = config.get<Record<string, unknown>>('engine') ?? {};
    return [
      new WhatsAppWebJsPlugin(settings, lids, browsers, selection, selector),
      new BaileysPlugin(messages, settings, lids),
    ];
  },
};

@Global()
@Module({
  imports: [TypeOrmModule.forFeature([BaileysStoredMessage, LidMapping], 'data')],
  // EngineRegistry is exported from this @Global module so the feature services that only need a
  // live engine can inject it directly, instead of importing SessionModule to reach the lifecycle
  // owner. It is a singleton by DI, which is what makes it a safe single source of truth.
  providers: [
    {
      provide: BROWSER_PACKAGE_STORE,
      useFactory: () => new FilesystemBrowserPackageStore({
        root: resolveBrowserPackageRoot(),
        clusterMode: process.env.BROWSER_PACKAGE_CLUSTER_MODE === 'true',
      }),
    },
    {
      provide: BrowserManagedRuntimePlatform,
      useFactory: (store: FilesystemBrowserPackageStore) => new BrowserManagedRuntimePlatform(store),
      inject: [BROWSER_PACKAGE_STORE],
    },
    {
      provide: BrowserManager,
      useFactory: (store: FilesystemBrowserPackageStore) => new BrowserManager(store),
      inject: [BROWSER_PACKAGE_STORE],
    },
    BrowserSwitchGate,
    BrowserSelectionService,
    BrowserV2RuntimeSelector,
    BaileysMessageStoreService,
    LidMappingStoreService,
    engineProviders,
    EngineProviderCatalog,
    EngineFactory,
    EngineRegistry,
  ],
  exports: [
    BROWSER_PACKAGE_STORE, BrowserManagedRuntimePlatform, BrowserSwitchGate, BrowserManager,
    BrowserSelectionService, BrowserV2RuntimeSelector, EngineFactory, LidMappingStoreService, EngineRegistry,
  ],
})
export class EngineModule {}
