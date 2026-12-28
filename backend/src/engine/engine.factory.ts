import { lstat, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PluginLoaderService } from '../core/plugins';
import { isSafeSessionName } from '../common/utils/path-safety';
import { createLogger } from '../common/services/logger.service';
import { EngineProviderCatalog } from './engine-provider-catalog.service';
import { BrowserV2RuntimeSelector } from './browser/runtime/browser-v2-runtime-selector';
import type { EngineAuthDirectory, EngineAuthPurgeReservation } from './interfaces/engine-auth-storage.interface';
import type { EngineCreateOptions } from './interfaces/engine-provider.interface';
import { NetworkConfigurationError, resolveEngineNetwork } from './network/effective-network-config';

export type { EngineCreateOptions } from './interfaces/engine-provider.interface';

@Injectable()
export class EngineFactory implements OnModuleInit {
  private readonly logger = createLogger('EngineFactory');
  private readonly engineType: string;

  constructor(
    private readonly config: ConfigService,
    private readonly pluginLoader: PluginLoaderService,
    private readonly catalog: EngineProviderCatalog,
    private readonly browserSelector: BrowserV2RuntimeSelector,
  ) {
    this.engineType = this.config.get<string>('engine.type') ?? 'whatsapp-web.js';
    this.catalog.require(this.engineType);
  }

  async onModuleInit(): Promise<void> {
    await this.browserSelector.initialize();
    const config = this.config.get<Record<string, unknown>>('engine') ?? {};
    for (const provider of this.catalog.list()) {
      this.pluginLoader.registerBuiltInPlugin(provider.manifest, provider, config);
    }
    await this.pluginLoader.enablePlugin(this.engineType);
  }

  private activeProvider() {
    const provider = this.catalog.require(this.engineType);
    if (this.pluginLoader.getPlugin(this.engineType)?.instance !== provider ||
        !this.pluginLoader.isPluginEnabled(this.engineType)) {
      throw new Error(`Engine '${this.engineType}' is unavailable; cannot start the session.`);
    }
    return provider;
  }

  create(options: EngineCreateOptions) {
    if (!isSafeSessionName(options.sessionId)) {
      throw new Error(`Refusing to create an engine for an unsafe session name: ${JSON.stringify(options.sessionId)}`);
    }
    const network = resolveEngineNetwork(options);
    const provider = this.activeProvider();
    if (network.mode === 'proxy' && !provider.readRuntime) {
      throw new NetworkConfigurationError('PROXY_ROUTING_UNSUPPORTED');
    }
    return provider.create({
      sessionId: options.sessionId,
      dbSessionId: options.dbSessionId,
      network,
      ...(options.runtimeIncarnation ? { runtimeIncarnation: options.runtimeIncarnation } : {}),
      ...(options.requireSavedProfile ? { requireSavedProfile: true } : {}),
      ...(options.preserveProfile ? { preserveProfile: true } : {}),
      ...(options.bindLaunch?{bindLaunch:options.bindLaunch}:{}),
      assertRouteCurrent: options.assertRouteCurrent,
    });
  }

  /** Remove session credentials from all registered providers, including inactive ones. */
  async purgeSessionData(sessionName: string): Promise<void> {
    if (!isSafeSessionName(sessionName)) throw new Error('Refusing to purge session data with unsafe session name');

    const reservations: EngineAuthPurgeReservation[] = [];
    const directories = new Map<string, EngineAuthDirectory[]>();
    try {
      for (const provider of this.catalog.list()) {
        const registration = this.pluginLoader.getPlugin(provider.manifest.id);
        if (registration && registration.instance !== provider) {
          throw new Error(`Credential cleanup cannot verify provider '${provider.manifest.id}'`);
        }
        const reservation = provider.authStorage.reservePurge(sessionName, registration?.config);
        reservations.push(reservation);
        for (const directory of reservation.directories) {
          const path = resolve(directory.path);
          const aliases = directories.get(path) ?? [];
          aliases.push(directory);
          directories.set(path, aliases);
        }
      }
      for (const reservation of reservations) await reservation.assertSafe();
      for (const aliases of directories.values()) for (const directory of aliases) directory.assertCurrent?.();

      const failures: string[] = [];
      for (const [path, aliases] of directories) {
        try {
          for (const directory of aliases) directory.assertCurrent?.();
          await rm(path, { recursive: true, force: true });
          try {
            await lstat(path);
            throw new Error('Credential directory still exists after purge');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
          this.logger.log('Purged session auth directory', { action: 'engine_purge', sessionName, dir: path });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          failures.push(message);
          this.logger.warn('Failed to purge session auth directory', {
            action: 'engine_purge_failed', sessionName, dir: path, error: message,
          });
        }
      }
      if (failures.length) throw new Error(`Credential purge incomplete: ${failures.join('; ')}`);
    } finally {
      for (const reservation of reservations.reverse()) reservation.release();
    }
  }

  getAvailableEngines() {
    return this.catalog.list().map(provider => {
      const library = provider.getEngineLibrary?.();
      return {
        id: provider.manifest.id,
        name: provider.manifest.name,
        enabled: this.pluginLoader.isPluginEnabled(provider.manifest.id),
        features: [...provider.getFeatures()],
        library: library && { name: library.name, version: library.version },
      };
    });
  }

  readProxyAllocationRuntime() {
    const provider = this.activeProvider();
    if (!provider.readRuntime) throw new Error('PROXY_ENGINE_UNSUPPORTED');
    const { runtimeKind, retirementKind, key } = provider.readRuntime();
    return { engine: this.engineType, instance: provider, runtimeKind, retirementKind, key };
  }

  getCurrentEngine(): string {
    return this.engineType;
  }
}
