import { resolveEngineNetwork, NetworkConfigurationError, type EffectiveNetworkConfig, type RouteAdmissionCheck } from './network/effective-network-config';

// src/engine/engine.factory.ts

import * as fs from 'fs';
import * as path from 'path';
import {
  Injectable,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { IWhatsAppEngine } from './interfaces/whatsapp-engine.interface';
import { WhatsAppWebJsAdapter } from './adapters/whatsapp-web-js.adapter';
import { BrowserManager, getLegacyBrowserManager } from './browser/browser.manager';
import { BrowserSelectionService } from './browser/browser-selection.service';
import { BrowserProfileManager } from './browser/browser-profile.manager';
import { WwebjsBrowserPreparation, type WwebjsEngineSettings } from './browser/runtime/wwebjs-browser-preparation';
import { reserveManagedProfilePurge } from './browser/runtime/browser-managed-profile-purge';
import { BrowserV2RuntimeSelector } from './browser/runtime/browser-v2-runtime-selector';

import {
  PluginLoaderService,
  PluginType,
  IEnginePlugin,
  PluginManifest,
} from '../core/plugins';

import { WhatsAppWebJsPlugin } from './builtin/whatsapp-web-js';
import { BaileysPlugin } from './builtin/baileys';

import { createLogger } from '../common/services/logger.service';

import { BaileysMessageStoreService } from './adapters/baileys-message-store.service';
import { LidMappingStoreService } from './identity/lid-mapping-store.service';

import { isSafeSessionName } from '../common/utils/path-safety';
import { ensurePrivateDir } from '../common/utils/private-dir.util';

export interface EngineCreateOptions {
  /**
   * Session NAME — the on-disk auth-directory key.
   */
  sessionId: string;

  /**
   * Session UUID — the DB-row key for FK-bound stores.
   */
  dbSessionId: string;

  network?: EffectiveNetworkConfig;
  assertRouteCurrent?: RouteAdmissionCheck;
  proxyUrl?: string;

  proxyType?:
    | 'http'
    | 'https'
    | 'socks4'
    | 'socks5';
}

@Injectable()
export class EngineFactory
  implements OnModuleInit
{
  private readonly logger =
    createLogger(
      'EngineFactory',
    );

  private readonly engineType:
    string;

  constructor(
    private readonly configService:
      ConfigService,

    private readonly pluginLoader:
      PluginLoaderService,

    private readonly baileysMessageStore:
      BaileysMessageStoreService,

    private readonly lidMappingStore:
      LidMappingStoreService,

    private readonly browserManager: BrowserManager = getLegacyBrowserManager(),
    @Optional() private readonly browserSelectionService?: BrowserSelectionService,
    @Optional() private readonly v2Selector?: BrowserV2RuntimeSelector,
  ) {
    this.engineType =
      this.configService
        .get<string>(
          'engine.type',
        ) ??
      'whatsapp-web.js';
  }

  async onModuleInit():
    Promise<void> {
    await this.v2Selector?.initialize();
    await this
      .registerBuiltInEngines();
  }

  private async registerBuiltInEngines():
    Promise<void> {
    const engineConfig =
      this.configService
        .get<
          Record<
            string,
            unknown
          >
        >(
          'engine',
        ) ??
      {};

    const wwjsManifest:
      PluginManifest = {
        id:
          'whatsapp-web.js',

        name:
          'WhatsApp Web.js Engine',

        version:
          '1.0.0',

        type:
          PluginType.ENGINE,

        description:
          'Official WhatsApp-web.js engine adapter',

        main:
          'index.ts',

        provides: [
          'whatsapp-engine',
        ],
      };

    const wwjsPlugin =
      new WhatsAppWebJsPlugin(
        engineConfig,
        this.lidMappingStore,
        this.browserManager,
        this.browserSelectionService,
        this.v2Selector,
      );

    this.pluginLoader
      .registerBuiltInPlugin(
        wwjsManifest,
        wwjsPlugin,
        engineConfig,
      );

    const baileysManifest:
      PluginManifest = {
        id:
          'baileys',

        name:
          'Baileys Engine',

        version:
          '1.0.0',

        type:
          PluginType.ENGINE,

        description:
          'Baileys (WebSocket, no-browser) engine adapter',

        main:
          'index.ts',

        provides: [
          'whatsapp-engine',
        ],
      };

    this.pluginLoader
      .registerBuiltInPlugin(
        baileysManifest,

        new BaileysPlugin(
          this.baileysMessageStore,
          engineConfig,
          this.lidMappingStore,
        ),

        engineConfig,
      );

    try {
      await this.pluginLoader
        .enablePlugin(
          this.engineType,
        );

      this.logger.log(
        `Engine plugin enabled: ${this.engineType}`,
        {
          action:
            'engine_enabled',

          engineType:
            this.engineType,
        },
      );
    } catch (error) {
      this.logger.error(
        `Failed to enable engine plugin: ${this.engineType}`,

        error instanceof
          Error
          ? error.message
          : String(
              error,
            ),

        {
          action:
            'engine_enable_failed',
        },
      );
    }
  }

  create(
    options:
      EngineCreateOptions,
  ):
    IWhatsAppEngine {
    if (
      !isSafeSessionName(
        options.sessionId,
      )
    ) {
      throw new Error(
        `Refusing to create an engine for an unsafe session name: ${JSON.stringify(
          options.sessionId,
        )}`,
      );
    }

    // Reject ambiguous inputs before touching credentials or invoking a plugin.
    if (options.network !== undefined) resolveEngineNetwork(options);
    /*
     * Ensure both engine credential directory shapes exist with
     * private permissions.
     */
    ensurePrivateDir(
      this.wwjsAuthDir(
        options.sessionId,
      ),
    );

    ensurePrivateDir(
      this.baileysAuthDir(
        options.sessionId,
      ),
    );

    const enginePlugin =
      this.pluginLoader
        .getPlugin(
          this.engineType,
        );

    if (
      enginePlugin
        ?.instance &&
      this.isEnginePlugin(
        enginePlugin.instance,
      )
    ) {
      const builtin = enginePlugin.instance instanceof BaileysPlugin || enginePlugin.instance instanceof WhatsAppWebJsPlugin;
      if (!builtin && options.network?.mode === 'proxy') {
        throw new NetworkConfigurationError('PROXY_ROUTING_UNSUPPORTED');
      }
      return enginePlugin
        .instance
        .createEngine({
          ...(builtin && options.network !== undefined ? { network: options.network } : {}),
          ...(builtin && options.assertRouteCurrent ? { assertRouteCurrent: options.assertRouteCurrent } : {}),
          sessionId:
            options.sessionId,

          dbSessionId:
            options.dbSessionId,

          proxyUrl:
            options.proxyUrl,

          proxyType:
            options.proxyType,
        }) as IWhatsAppEngine;
    }

    this.logger.warn(
      `Engine plugin ${this.engineType} not available, using fallback`,
      {
        action:
          'engine_fallback',
      },
    );

    return this
      .createFallbackEngine(
        options,
      );
  }

  /**
   * Remove all persistent credential/store directories belonging to a session.
   *
   * Both engine shapes are removed because ENGINE_TYPE may change between
   * deployments, and a previously used engine may still have credentials on disk.
   */
  async purgeSessionData(
    sessionName: string,
  ):
    Promise<void> {
    if (
      !isSafeSessionName(
        sessionName,
      )
    ) {
      this.logger.warn(
        'Refusing to purge session data for an unsafe session name',
        {
          action:
            'engine_purge_unsafe',

          sessionName:
            JSON.stringify(
              sessionName,
            ),
        },
      );

      throw new Error('Refusing to purge session data with unsafe session name');
    }

    // A built-in plugin can hold an effective persisted override (context.config)
    // different from ConfigService. Use the plugin's actual profile root to
    // prevent deleting credentials from a different on-disk location.
    const wwjsPlugin = this.pluginLoader.getPlugin('whatsapp-web.js')?.instance;
    const profileRoots = new Set<string>([path.resolve(new WwebjsBrowserPreparation(
      this.browserManager, this.browserSelectionService).profileBasePath(this.fallbackBrowserSettings()))]);
    if (wwjsPlugin instanceof WhatsAppWebJsPlugin) {
      profileRoots.add(path.resolve(wwjsPlugin.getEffectiveProfileBasePath()));
    }
    const profileManagers = [...profileRoots].map(root => new BrowserProfileManager(root, [], this.browserManager));
    // Acquire every known managed namespace's exclusive purge lock before
    // removing ANY credential directory (including the other engine's).
    const managedPurge = reserveManagedProfilePurge(sessionName);
    try {
      // Credential deletion cannot race a peer's live browser or a crashed owner whose state
      // has not been verified. Check BEFORE deleting any engine directory, not after a partial purge.
      for (const profileManager of profileManagers) {
        await profileManager.assertProfileUnlocked(sessionName);
        await profileManager.assertNoConflictingBrowserProcesses(sessionName, this.logger);
      }
      for (const profileManager of profileManagers) await profileManager.assertProfileUnlocked(sessionName);

      const dirs = [
        { engine: 'whatsapp-web.js', dir: this.wwjsAuthDir(sessionName) },
        { engine: 'baileys', dir: this.baileysAuthDir(sessionName) },
        ...profileManagers.map(manager => ({ engine: 'browser', dir: manager.getProfilePath(sessionName) })),
        ...managedPurge.paths.map(dir => ({ engine: 'managed-browser', dir })),
      ];
      if (wwjsPlugin instanceof WhatsAppWebJsPlugin) dirs.push({ engine: 'whatsapp-web.js',
        dir: path.join(path.resolve(wwjsPlugin.getEffectiveSessionDataPath()), `session-${sessionName}`) });
      const uniqueDirs = [...new Map(dirs.map(item => [path.resolve(item.dir), item])).values()];
      // Revalidate managed reservations after the direct profile scans and
      // before the first destructive operation.
      for (const dir of managedPurge.paths) managedPurge.assertCurrent(dir);

      const failures: string[] = [];
      for (
        const {
          engine,
          dir,
        }
        of uniqueDirs
      ) {
        try {
          if (engine === 'managed-browser') managedPurge.assertCurrent(dir);
          await fs.promises
            .rm(
              dir,
              {
                recursive:
                  true,

                force:
                  true,
              },
            );

          // fs.rm(force) can return successfully for an absent directory, which is fine; it must
          // NEVER return success while any credential-bearing directory remains on disk.
          try {
            await fs.promises.lstat(dir);
            throw new Error('Credential directory still exists after purge');
          } catch (checkError) {
            if ((checkError as NodeJS.ErrnoException).code !== 'ENOENT') throw checkError;
          }
          this.logger.log(
            'Purged session auth directory',
            {
              action:
                'engine_purge',

              engine,

              sessionName,

              dir,
            },
          );
        } catch (error) {
          failures.push(`${engine}: ${error instanceof Error ? error.message : String(error)}`);
          this.logger.warn(
            'Failed to purge session auth directory',
            {
              action:
                'engine_purge_failed',

              engine,

              sessionName,

              dir,

              error:
                error instanceof
                  Error
                  ? error.message
                  : String(
                      error,
                    ),
            },
          );
        }
      }
      if (failures.length > 0) {
        // Do not release a database name while its old WhatsApp linked-device identity survives.
        throw new Error(`Credential purge incomplete: ${failures.join('; ')}`);
      }
    } finally { managedPurge.release(); }
  }

  /**
   * whatsapp-web.js auth directory.
   */
  private wwjsAuthDir(
    sessionName: string,
  ):
    string {
    const sessionDataPath =
      this.configService
        .get<string>(
          'engine.sessionDataPath',
        ) ??
      './data/sessions';

    return path.join(
      path.resolve(
        sessionDataPath,
      ),
      `session-${sessionName}`,
    );
  }

  /**
   * Baileys auth directory.
   */
  private baileysAuthDir(
    sessionName: string,
  ):
    string {
    const authDir =
      this.configService
        .get<string>(
          'engine.baileys.authDir',
        ) ??
      './data/baileys';

    return path.join(
      authDir,
      sessionName,
    );
  }

  private isEnginePlugin(
    instance:
      unknown,
  ):
    instance is
      IEnginePlugin {
    return (
      typeof instance ===
        'object' &&
      instance !==
        null &&
      'type' in
        instance &&
      instance.type ===
        PluginType.ENGINE &&
      'createEngine' in
        instance &&
      typeof (
        instance as {
          createEngine:
            unknown;
        }
      ).createEngine ===
        'function'
    );
  }

  private createFallbackEngine(
    options:
      EngineCreateOptions,
  ):
    IWhatsAppEngine {
    if (
      this.engineType !==
      'whatsapp-web.js'
    ) {
      throw new Error(
        `Engine '${this.engineType}' is unavailable and has no direct fallback; cannot start the session.`,
      );
    }

    return new WhatsAppWebJsAdapter(new WwebjsBrowserPreparation(this.browserManager,
      this.browserSelectionService, this.v2Selector, this.lidMappingStore)
      .prepare(this.fallbackBrowserSettings(), options));
  }

  private fallbackBrowserSettings(): WwebjsEngineSettings {
    return {
      sessionDataPath: this.configService.get<string>('engine.sessionDataPath'),
      browser: {
        type: this.configService.get<unknown>('engine.browser.type'),
        executablePath: this.configService.get<string>('engine.browser.executablePath'),
        profileBasePath: this.configService.get<string>('engine.browser.profileBasePath'),
      },
      brave: {
        executablePath: this.configService.get<string>('engine.brave.executablePath'),
        profileBasePath: this.configService.get<string>('engine.brave.profileBasePath'),
      },
      puppeteer: {
        headless: this.configService.get<boolean>('engine.puppeteer.headless'),
        args: this.configService.get<string[]>('engine.puppeteer.args'),
        executablePath: this.configService.get<string>('engine.puppeteer.executablePath'),
        protocolTimeoutMs: this.configService.get<number>('engine.puppeteer.protocolTimeoutMs'),
      },
    };
  }

  // ============================================================================
  // Query Methods for API/Dashboard
  // ============================================================================

  getAvailableEngines():
    Array<{
      id: string;
      name: string;
      enabled: boolean;
      features: string[];

      library?: {
        name: string;
        version: string;
      };
    }> {
    const enginePlugins =
      this.pluginLoader
        .getPluginsByType(
          PluginType.ENGINE,
        );

    return enginePlugins
      .map(
        plugin => {
          const inst =
            plugin.instance;

          const features =
            inst &&
            this.isEnginePlugin(
              inst,
            )
              ? inst
                  .getFeatures()
              : [];

          const library =
            inst &&
            this.isEnginePlugin(
              inst,
            )
              ? inst
                  .getEngineLibrary?.()
              : undefined;

          return {
            id:
              plugin.manifest.id,

            name:
              plugin.manifest.name,

            enabled:
              this.pluginLoader
                .isPluginEnabled(
                  plugin.manifest.id,
                ),

            features,

            library,
          };
        },
      );
  }

  /** Internal read-only admission snapshot. Never launches or certifies egress. */
  readProxyAllocationRuntime() {
    const instance = this.pluginLoader.getPlugin(this.engineType)?.instance;
    const active = this.isEnginePlugin(instance) ? instance : undefined;
    if (this.engineType === 'baileys') {
      if (!(active instanceof BaileysPlugin)) throw new Error('PROXY_ENGINE_UNSUPPORTED');
      return { engine: 'baileys' as const, instance: active, key: JSON.stringify(active.getEngineLibrary()), runtimeKind: null };
    }
    if (this.engineType !== 'whatsapp-web.js' || (active && !(active instanceof WhatsAppWebJsPlugin))) {
      throw new Error('PROXY_ENGINE_UNSUPPORTED');
    }
    const { selected, managedCdp } = active instanceof WhatsAppWebJsPlugin
      ? active.readBrowserSelection()
      : new WwebjsBrowserPreparation(this.browserManager, this.browserSelectionService, this.v2Selector)
        .readSelection(this.fallbackBrowserSettings());
    const reference = managedCdp?.reference ?? selected.reference;
    const entry = selected.registry.resolveReference(reference);
    return { engine: 'whatsapp-web.js' as const, instance: active, runtimeKind: entry.descriptor.runtimeKind,
      key: JSON.stringify([reference.origin, reference.providerId, reference.version, reference.artifactSha256 ?? null,
        selected.registry.generation, selected.settings, entry.revision ?? null, process.platform, process.arch]) };
  }

  getCurrentEngine():
    string {
    return this.engineType;
  }
}
