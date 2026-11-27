import { Global, Module } from '@nestjs/common';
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

@Global()
@Module({
  imports: [TypeOrmModule.forFeature([BaileysStoredMessage, LidMapping], 'data')],
  // EngineRegistry is exported from this @Global module so the feature services that only need a
  // live engine can inject it directly, instead of importing SessionModule to reach the lifecycle
  // owner. It is a singleton by DI, which is what makes it a safe single source of truth.
  providers: [{ provide: BROWSER_PACKAGE_STORE, useFactory: () => new FilesystemBrowserPackageStore({
    root: resolveBrowserPackageRoot(),
    clusterMode: process.env.BROWSER_PACKAGE_CLUSTER_MODE === 'true',
  }) }, { provide: BrowserManagedRuntimePlatform, useFactory: (store: FilesystemBrowserPackageStore) =>
    new BrowserManagedRuntimePlatform(store), inject: [BROWSER_PACKAGE_STORE] }, BrowserSwitchGate, { provide: BrowserManager, useFactory: (store: FilesystemBrowserPackageStore) => new BrowserManager(store), inject: [BROWSER_PACKAGE_STORE] }, BrowserSelectionService, BrowserV2RuntimeSelector, EngineFactory, BaileysMessageStoreService, LidMappingStoreService, EngineRegistry],
  exports: [BROWSER_PACKAGE_STORE, BrowserManagedRuntimePlatform, BrowserSwitchGate, BrowserManager, BrowserSelectionService, BrowserV2RuntimeSelector, EngineFactory, LidMappingStoreService, EngineRegistry],
})
export class EngineModule {}
