import type { WhatsAppWebJsConfig } from '../../adapters/whatsapp-web-js.adapter';
import type { LidMappingStore } from '../../identity/lid-mapping-store.service';
import { BrowserProfileManager } from '../browser-profile.manager';
import { BrowserManager, getLegacyBrowserManager } from '../browser.manager';
import { BrowserSelectionService, type SelectedBrowser } from '../browser-selection.service';
import { resolveBrowserSettings, resolveBrowserProfileBasePath, type BrowserConfigInput } from '../browser-config';
import type { BrowserInterface } from '../interfaces/browser.interface';
import type { BrowserRuntimeProvider } from '../contracts';
import { ChromiumRuntimeProvider } from '../providers/chromium-direct/chromium-runtime.provider';
import { assertManagedWhatsAppBinding } from './browser-managed-whatsapp-binding';
import type { BrowserV2RuntimeSelector } from './browser-v2-runtime-selector';
import { assertBrowserSwitchRuntimeAllowed } from '../compatibility/browser-switch-restore';
import { resolveEngineNetwork, type EffectiveNetworkConfig, type RouteAdmissionCheck, type NetworkProxyProtocol } from '../../network/effective-network-config';

export type WwebjsEngineSettings = BrowserConfigInput & {
  readonly sessionDataPath?: string;
  readonly puppeteer?: WhatsAppWebJsConfig['puppeteer'];
};
export type WwebjsSessionInput = {
  readonly sessionId: string;
  readonly network?: EffectiveNetworkConfig;
  bindLaunch?: (browserId:string)=>Promise<void>;
  runtimeIncarnation?: string;
  dbSessionId?: string;
  requireSavedProfile?: boolean;
  preserveProfile?: boolean;
  assertRouteCurrent?: RouteAdmissionCheck;
  readonly proxyUrl?: string | null;
  readonly proxyType?: NetworkProxyProtocol | null;
};
export type ResolvedWhatsAppWebJsConfig = WhatsAppWebJsConfig & {
  browserDriver: BrowserInterface;
  browserRuntimeProvider: BrowserRuntimeProvider;
  browserProfileManager: BrowserProfileManager;
};

const ENGINE_BROWSER_DEFAULTS = Object.freeze({
  profileBasePath: '/data/brave-profiles', executablePath: '/usr/bin/brave',
});

/** The plugin and fallback use one settings/selection/profile composition path.
 * This is synchronous and side-effect free with respect to profile storage and
 * native processes; actual launch/lease acquisition remains in the lifecycle.
 */
export class WwebjsBrowserPreparation {
  private readonly selection: BrowserSelectionService;
  constructor(private readonly registry: BrowserManager,
    selection?: BrowserSelectionService,
    private readonly managedSelector?: BrowserV2RuntimeSelector,
    private readonly lidMappingStore?: LidMappingStore) {
    this.selection = selection ?? new BrowserSelectionService(registry);
  }

  profileBasePath(settings: WwebjsEngineSettings): string {
    return resolveBrowserProfileBasePath(settings, ENGINE_BROWSER_DEFAULTS.profileBasePath);
  }

  /** Read-only selection shared by launch and proxy allocation admission. */
  readSelection(settings: WwebjsEngineSettings) {
    // Validate the durable managed selection first: a broken installed pin is
    // never an instruction to start a direct Chromium instead.
    const managedCdp = this.managedSelector?.getManagedBinding();
    const selected = this.selection.select(settings, ENGINE_BROWSER_DEFAULTS);
    const browser = selected.settings;
    assertBrowserSwitchRuntimeAllowed({ type: browser.type,
      executablePath: settings.browser?.executablePath ?? '', profileBasePath: browser.profileBasePath },
      selected.registry, managedCdp?.reference);
    return { selected, managedCdp };
  }

  prepare(settings: WwebjsEngineSettings, session: WwebjsSessionInput): ResolvedWhatsAppWebJsConfig {
    if (session.network !== undefined) resolveEngineNetwork(session);
    const { selected, managedCdp } = this.readSelection(settings);
    const browser = selected.settings;
    const puppeteer = settings.puppeteer ?? {};
    return resolveWwebjsBrowserConfig({
      browserRegistry: this.registry,
      browserSelection: selected,
      managedCdp,
      sessionId: session.sessionId,
      sessionDataPath: settings.sessionDataPath ?? './data/sessions',
      puppeteer: {
        headless: puppeteer.headless ?? true,
        args: [...(puppeteer.args ?? ['--no-sandbox', '--disable-setuid-sandbox'])],
        executablePath: puppeteer.executablePath,
        protocolTimeoutMs: puppeteer.protocolTimeoutMs,
      },
      browser,
      brave: browser.type === 'brave' ? {
        executablePath: browser.executablePath, profileBasePath: browser.profileBasePath,
      } : undefined,
      ...(session.network !== undefined ? { network: session.network } : {}),
      ...(session.dbSessionId ? {dbSessionId: session.dbSessionId} : {}),
      ...(session.requireSavedProfile ? { requireSavedProfile: true } : {}),
      ...(session.preserveProfile ? { preserveProfile: true } : {}),
      ...(session.bindLaunch ? {bindLaunch:session.bindLaunch}:{}),
      ...(session.runtimeIncarnation ? { runtimeIncarnation: session.runtimeIncarnation } : {}),
      ...(session.assertRouteCurrent ? { assertRouteCurrent: session.assertRouteCurrent } : {}),
      proxy: session.proxyUrl !== undefined && session.proxyUrl !== null ? {
        url: session.proxyUrl, type: session.proxyType ?? 'http',
      } : undefined,
      lidMappingStore: this.lidMappingStore,
    });
  }
}

/** Standalone adapter compatibility and normal engine creation share this resolver.
 * A selected snapshot is pinned across the handoff; no second registry generation
 * can replace the driver/provider. Historical process matchers remain available
 * through the live registry for orphan recovery, independently of selection.
 */
export function resolveWwebjsBrowserConfig(config: WhatsAppWebJsConfig): ResolvedWhatsAppWebJsConfig {
  if (Object.hasOwn(config, 'braveProfileManager')) throw new Error('Deprecated profile manager option; use browserProfileManager');
  if (config.managedCdp) assertManagedWhatsAppBinding(config.managedCdp);
  const registry = config.browserRegistry ?? getLegacyBrowserManager();
  const pinned: SelectedBrowser | undefined = config.browserSelection;
  const snapshot = pinned?.registry ?? registry.snapshot();
  const settings = resolveBrowserSettings(config, {
    profileBasePath: process.env.BRAVE_PROFILE_PATH ?? './data/brave-profiles',
  }, snapshot);
  if (pinned && (settings.type !== pinned.settings.type ||
      settings.executablePath !== pinned.settings.executablePath ||
      settings.profileBasePath !== pinned.settings.profileBasePath ||
      settings.strictExecutablePath !== pinned.settings.strictExecutablePath)) {
    throw new Error('Browser settings do not match pinned selection');
  }
  const driver = config.browserDriver ?? pinned?.driver ?? snapshot.resolve(settings.type);
  if (driver.type !== settings.type || (pinned && driver !== pinned.driver)) {
    throw new Error(`Browser driver mismatch: requested ${settings.type}, received ${driver.type}`);
  }
  const registeredProvider = snapshot.resolveProvider(settings.type);
  const provider = config.browserRuntimeProvider ?? (snapshot.resolve(settings.type) === driver
    ? registeredProvider : new ChromiumRuntimeProvider(driver, {
      displayName: String(driver.type), source: 'built-in',
    }));
  if (provider.descriptor.reference.providerId !== driver.type ||
      (pinned && provider !== registeredProvider)) throw new Error('Browser runtime provider mismatch');
  const profiles = config.browserProfileManager ??
    new BrowserProfileManager(settings.profileBasePath, [driver], registry);
  return {
    ...config, browserRegistry: registry,
    browser: { ...config.browser, ...settings },
    browserDriver: driver, browserRuntimeProvider: provider,
    browserProfileManager: profiles,
  };
}
