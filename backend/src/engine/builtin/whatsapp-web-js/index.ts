/**
 * WhatsApp-web.js Engine Plugin
 * Built-in engine plugin that wraps the whatsapp-web.js library
 */

import { PluginContext, PluginType, IEnginePlugin } from '../../../core/plugins';
import { IWhatsAppEngine } from '../../interfaces/whatsapp-engine.interface';
import { WhatsAppWebJsAdapter } from '../../adapters/whatsapp-web-js.adapter';
import { LidMappingStore } from '../../identity/lid-mapping-store.service';
import { BrowserManager, getLegacyBrowserManager } from '../../browser/browser.manager';
import { BrowserSelectionService } from '../../browser/browser-selection.service';
import { inspectWwebjsRuntime } from '../../adapters/wwebjs-runtime-compat';
import type { BrowserV2RuntimeSelector } from '../../browser/runtime/browser-v2-runtime-selector';
import { WwebjsBrowserPreparation, type WwebjsEngineSettings, type WwebjsSessionInput } from '../../browser/runtime/wwebjs-browser-preparation';

export class WhatsAppWebJsPlugin implements IEnginePlugin {
  type = PluginType.ENGINE as const;
  private context?: PluginContext;

  // The engine config blob is also supplied at construction so createEngine has operator
  // config even if enablePlugin fails before onLoad runs (which would leave this.context unset).
  // The healthy path still prefers context.config (it carries any persisted-override merge).
  constructor(
    private readonly registeredConfig?: Record<string, unknown>,
    // Shared lid<->phone table, threaded to the adapter so it can persist learned phone->lid pairs
    // (mirrors how BaileysPlugin receives it; #583 R3).
    private readonly lidMappingStore?: LidMappingStore,
    private readonly browserManager: BrowserManager = getLegacyBrowserManager(),
    private readonly browserSelectionService?: BrowserSelectionService,
    private readonly v2Selector?: BrowserV2RuntimeSelector,
  ) {}

  onLoad(context: PluginContext): Promise<void> {
    this.context = context;
    context.logger.log('WhatsApp-web.js engine plugin loaded');
    return Promise.resolve();
  }

  onEnable(context: PluginContext): Promise<void> {
    context.logger.log('WhatsApp-web.js engine plugin enabled');
    return Promise.resolve();
  }

  onDisable(context: PluginContext): Promise<void> {
    context.logger.log('WhatsApp-web.js engine plugin disabled');
    return Promise.resolve();
  }

  createEngine(config: Record<string, unknown>): IWhatsAppEngine {
    const preparation = new WwebjsBrowserPreparation(this.browserManager,
      this.browserSelectionService, this.v2Selector, this.lidMappingStore);
    return new WhatsAppWebJsAdapter(preparation.prepare(this.effectiveSettings(), {
      sessionId: config.sessionId as string,
      proxyUrl: config.proxyUrl as WwebjsSessionInput['proxyUrl'],
      proxyType: config.proxyType as WwebjsSessionInput['proxyType'],
      ...(config.network !== undefined ? { network: config.network as WwebjsSessionInput['network'] } : {}),
      ...(config.assertRouteCurrent ? { assertRouteCurrent: config.assertRouteCurrent as WwebjsSessionInput['assertRouteCurrent'] } : {}),
    }));
  }

  /** Uses the same effective plugin overrides and selection as createEngine. */
  readBrowserSelection() {
    return new WwebjsBrowserPreparation(this.browserManager, this.browserSelectionService, this.v2Selector)
      .readSelection(this.effectiveSettings());
  }

  private effectiveSettings(): WwebjsEngineSettings {
    return (this.context?.config ?? this.registeredConfig ?? {}) as WwebjsEngineSettings;
  }

  /** The same persisted plugin override is used for launch and credential purge. */
  getEffectiveProfileBasePath(): string {
    return new WwebjsBrowserPreparation(this.browserManager, this.browserSelectionService)
      .profileBasePath(this.effectiveSettings());
  }

  getEffectiveSessionDataPath(): string {
    return this.effectiveSettings().sessionDataPath ?? './data/sessions';
  }

  getFeatures(): string[] {
    return [
      'text-messages',
      'media-messages',
      'location-messages',
      'contact-messages',
      'group-management',
      'message-reactions',
      'message-replies',
      'message-forwarding',
      'message-deletion',
      'read-receipts',
      'typing-indicator',
      'labels',
      'channels',
      'status-updates',
      // No 'catalog': whatsapp-web.js has no catalog/product API, so the adapter 501s those methods —
      // advertising the feature here would promise clients a capability the engine cannot deliver.
    ];
  }

  getEngineLibrary(): { name: string; version: string } {
    // The actual whatsapp-web.js library version (e.g. 1.34.7), surfaced so operators can see which
    // engine version is really running — distinct from this adapter plugin's manifest version (1.0.0).
    let version = 'unknown';

    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      version = (require('whatsapp-web.js/package.json') as { version: string }).version;
    } catch {
      // Keep 'unknown' if the package metadata can't be resolved at runtime.
    }

    return {
      name: 'whatsapp-web.js',
      version,
    };
  }

  healthCheck(): Promise<{ healthy: boolean; message?: string }> {
    const runtime = inspectWwebjsRuntime();
    // Plugin compatibility is NOT proof of browser launch, linked-device login, or event delivery.
    // Only fail for a confirmed incompatible installed source, never missing/bundled metadata.
    const healthy = runtime.attachEventListenersMethod !== 'missing' &&
      runtime.messageIdNormalization !== 'missing';
    return Promise.resolve({
      healthy,
      message: healthy
        ? `whatsapp-web.js ${runtime.version}: plugin source appears compatible ` +
            `(bridge method: ${runtime.attachEventListenersMethod}, message IDs: ${runtime.messageIdNormalization}). ` +
            'Live session/browser/bridge health is verified separately.'
        : `whatsapp-web.js ${runtime.version}: installed source is missing a required method or ID normalization; ` +
            'check 1.34.8 install and postinstall patches.',
    });
  }
}

export default WhatsAppWebJsPlugin;


