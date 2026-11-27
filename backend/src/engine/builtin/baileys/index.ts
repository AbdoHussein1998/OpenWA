import { resolve } from 'node:path';
import { ensurePrivateDir } from '../../../common/utils/private-dir.util';
import { isSafeSessionName } from '../../../common/utils/path-safety';
import type { EngineCreateOptions, EngineProvider } from '../../interfaces/engine-provider.interface';
import type { EngineRuntimeDescriptor, RetirementOutcome } from '../../interfaces/engine-runtime.interface';
import { resolveEngineNetwork } from '../../network/effective-network-config';
/**
 * Baileys Engine Plugin
 * Built-in engine plugin that wraps the @whiskeysockets/baileys library (minimal slice).
 */

import { PluginContext, PluginType } from '../../../core/plugins';
import { IWhatsAppEngine } from '../../interfaces/whatsapp-engine.interface';
import { BaileysAdapter } from '../../adapters/baileys.adapter';
import { BaileysMessageStore } from '../../types/baileys.types';
import { LidMappingStore } from '../../identity/lid-mapping-store.service';

export class BaileysPlugin implements EngineProvider {
  type = PluginType.ENGINE as const;
  readonly manifest = {
    id: 'baileys', name: 'Baileys Engine', version: '1.0.0', type: PluginType.ENGINE as const,
    description: 'Baileys (WebSocket, no-browser) engine adapter', main: 'index.ts',
    provides: ['whatsapp-engine'],
  };
  readonly authStorage = {
    reservePurge: (sessionName: string, registeredConfig?: Record<string, unknown>) => ({
      directories: [this.registeredConfig ?? {}, registeredConfig ?? this.registeredConfig,
        this.context?.config ?? this.registeredConfig].map(config => ({
        path: resolve(this.authRoot(config), sessionName),
      })),
      assertSafe: async () => {},
      release: () => {},
    }),
  };
  private context?: PluginContext;

  // RegisteredConfig (the engine config blob) is also supplied at construction so createEngine
  // has operator config even if enablePlugin fails before onLoad runs (this.context stays unset). The
  // healthy path still prefers context.config (it carries any persisted-override merge).
  constructor(
    private readonly messageStore?: BaileysMessageStore,
    private readonly registeredConfig?: Record<string, unknown>,
    private readonly lidMappingStore?: LidMappingStore,
  ) {}

  onLoad(context: PluginContext): Promise<void> {
    this.context = context;
    context.logger.log('Baileys engine plugin loaded');
    return Promise.resolve();
  }

  onEnable(context: PluginContext): Promise<void> {
    context.logger.log('Baileys engine plugin enabled');
    return Promise.resolve();
  }

  onDisable(context: PluginContext): Promise<void> {
    context.logger.log('Baileys engine plugin disabled');
    return Promise.resolve();
  }

  createEngine(config: Record<string, unknown>): IWhatsAppEngine {
    return this.create(config as unknown as EngineCreateOptions);
  }

  create(options: EngineCreateOptions): IWhatsAppEngine {
    const { sessionId, dbSessionId, proxyUrl, proxyType, network, assertRouteCurrent } = options;
    if (!isSafeSessionName(sessionId)) throw new Error('Unsafe Baileys session name');
    resolveEngineNetwork(options);
    const authDir = this.authRoot(this.context?.config ?? this.registeredConfig);
    ensurePrivateDir(resolve(authDir, sessionId));
    return new BaileysAdapter({
      sessionId,
      dbSessionId,
      authDir,
      proxyUrl,
      proxyType,
      network,
      assertRouteCurrent,
      messageStore: this.messageStore,
      lidMappingStore: this.lidMappingStore,
    });
  }

  private authRoot(config?: Record<string, unknown>): string {
    return (config?.baileys as { authDir?: string } | undefined)?.authDir ?? './data/baileys';
  }

  readRuntime(): EngineRuntimeDescriptor {
    return { runtimeKind: null, retirementKind: 'baileys', key: JSON.stringify(this.getEngineLibrary()) };
  }

  async recoverRuntime(): Promise<RetirementOutcome> {
    return { status: 'unsupported' };
  }

  getFeatures(): string[] {
    return [
      'text-messages',
      'typing-indicator',
      'media-messages',
      'location-messages',
      'contact-messages',
      'message-replies',
      'message-forwarding',
      'message-reactions',
      'message-deletion',
      'group-management',
      'read-receipts',
    ];
  }

  getEngineLibrary(): { name: string; version: string } {
    let version = 'unknown';
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      version = (require('@whiskeysockets/baileys/package.json') as { version: string }).version;
    } catch {
      // Keep 'unknown' if the package metadata can't be resolved at runtime.
    }
    return { name: '@whiskeysockets/baileys', version };
  }

  healthCheck(): Promise<{ healthy: boolean; message?: string }> {
    return Promise.resolve({ healthy: true, message: 'Baileys engine is available' });
  }
}

export default BaileysPlugin;
