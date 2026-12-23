/**
 * WhatsApp-web.js Engine Plugin
 * Built-in engine plugin that wraps the whatsapp-web.js library
 */

import { join, resolve } from 'node:path';
import { PluginContext, PluginType } from '../../../core/plugins';
import { createLogger } from '../../../common/services/logger.service';
import { ensurePrivateDir } from '../../../common/utils/private-dir.util';
import { isSafeSessionName } from '../../../common/utils/path-safety';
import type { EngineCreateOptions, EngineProvider } from '../../interfaces/engine-provider.interface';
import type { EngineAuthPurgeReservation } from '../../interfaces/engine-auth-storage.interface';
import type { EngineRuntimeDescriptor, RetirementOutcome } from '../../interfaces/engine-runtime.interface';
import { IWhatsAppEngine } from '../../interfaces/whatsapp-engine.interface';
import { WhatsAppWebJsAdapter } from '../../adapters/whatsapp-web-js.adapter';
import { LidMappingStore } from '../../identity/lid-mapping-store.service';
import { BrowserManager, getLegacyBrowserManager } from '../../browser/browser.manager';
import { BrowserSelectionService } from '../../browser/browser-selection.service';
import { inspectWwebjsRuntime } from '../../adapters/wwebjs-runtime-compat';
import type { BrowserV2RuntimeSelector } from '../../browser/runtime/browser-v2-runtime-selector';
import { WwebjsBrowserPreparation, type WwebjsEngineSettings } from '../../browser/runtime/wwebjs-browser-preparation';
import { BrowserProfileManager } from '../../browser/browser-profile.manager';
import { reserveManagedProfilePurge } from '../../browser/runtime/browser-managed-profile-purge';

export class WhatsAppWebJsPlugin implements EngineProvider {
  type = PluginType.ENGINE as const;
  readonly manifest = {
    id: 'whatsapp-web.js', name: 'WhatsApp Web.js Engine', version: '1.0.0', type: PluginType.ENGINE as const,
    description: 'Official WhatsApp-web.js engine adapter', main: 'index.ts', provides: ['whatsapp-engine'],
  };
  readonly authStorage = { reservePurge: this.reservePurge.bind(this) };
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
    return this.create(config as unknown as EngineCreateOptions);
  }

  create(options: EngineCreateOptions): IWhatsAppEngine {
    if (!isSafeSessionName(options.sessionId)) throw new Error('Unsafe WhatsApp Web.js session name');
    const preparation = new WwebjsBrowserPreparation(this.browserManager,
      this.browserSelectionService, this.v2Selector, this.lidMappingStore);
    const config = preparation.prepare(this.effectiveSettings(), options);
    ensurePrivateDir(join(resolve(config.sessionDataPath ?? './data/sessions'), `session-${options.sessionId}`));
    return new WhatsAppWebJsAdapter(config);
  }

  /** Uses the same effective plugin overrides and selection as createEngine. */
  readBrowserSelection() {
    return new WwebjsBrowserPreparation(this.browserManager, this.browserSelectionService, this.v2Selector)
      .readSelection(this.effectiveSettings());
  }

  private effectiveSettings(): WwebjsEngineSettings {
    return (this.context?.config ?? this.registeredConfig ?? {}) as WwebjsEngineSettings;
  }

  readRuntime(): EngineRuntimeDescriptor {
    const { selected, managedCdp } = this.readBrowserSelection();
    const reference = managedCdp?.reference ?? selected.reference;
    const entry = selected.registry.resolveReference(reference);
    const runtimeKind = entry.descriptor.runtimeKind;
    return {
      runtimeKind,
      retirementKind: runtimeKind === 'container-cdp' ? null : runtimeKind,
      key: JSON.stringify([reference.origin, reference.providerId, reference.version, reference.artifactSha256 ?? null,
        selected.registry.generation, selected.settings, entry.revision ?? null, process.platform, process.arch,
        { headless: this.effectiveSettings().puppeteer?.headless ?? true,
          args: this.effectiveSettings().puppeteer?.args ?? ['--no-sandbox', '--disable-setuid-sandbox'] }]),
    };
  }

  getEffectiveProfileBasePath(): string {
    return new WwebjsBrowserPreparation(this.browserManager, this.browserSelectionService)
      .profileBasePath(this.effectiveSettings());
  }

  getEffectiveSessionDataPath(): string {
    return this.effectiveSettings().sessionDataPath ?? './data/sessions';
  }

  async recoverRuntime(): Promise<RetirementOutcome> {
    return { status: 'unsupported' };
  }

  private reservePurge(sessionName: string, registeredConfig?: Record<string, unknown>): EngineAuthPurgeReservation {
    const preparation = new WwebjsBrowserPreparation(this.browserManager, this.browserSelectionService);
    const configurations = [this.registeredConfig ?? {}, registeredConfig ?? this.registeredConfig ?? {}, this.effectiveSettings()] as WwebjsEngineSettings[];
    const profileRoots = new Set(configurations.map(settings => resolve(preparation.profileBasePath(settings))));
    const managers = [...profileRoots].map(root => new BrowserProfileManager(root, [], this.browserManager));
    const managed = reserveManagedProfilePurge(sessionName);
    const logger = createLogger('EngineFactory');
    return {
      directories: [
        ...configurations.map(settings => ({
          path: join(resolve(settings.sessionDataPath ?? './data/sessions'), `session-${sessionName}`),
        })),
        ...managers.map(manager => ({ path: manager.getProfilePath(sessionName) })),
        ...managed.paths.map(path => ({ path, assertCurrent: () => managed.assertCurrent(path) })),
      ],
      async assertSafe() {
        for (const manager of managers) {
          await manager.assertProfileUnlocked(sessionName);
          await manager.assertNoConflictingBrowserProcesses(sessionName, logger);
        }
        for (const manager of managers) await manager.assertProfileUnlocked(sessionName);
      },
      release: managed.release,
    };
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


