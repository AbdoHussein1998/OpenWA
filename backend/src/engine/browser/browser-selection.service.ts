import { Injectable } from '@nestjs/common';
import { resolveBrowserSettings, type BrowserConfigInput, type ResolvedBrowserSettings } from './browser-config';
import { BrowserManager, type BrowserRegistrySnapshot } from './browser.manager';
import type { BrowserInterface } from './interfaces/browser.interface';
import type { BrowserPackageReference } from './contracts/browser-package-reference';

export interface SelectedBrowser {
  readonly settings: ResolvedBrowserSettings;
  readonly driver: BrowserInterface;
  readonly registry: BrowserRegistrySnapshot;
  readonly reference: BrowserPackageReference;
}

/**
 * One authoritative selection boundary for plugin, engine fallback and infra.
 * Keeps the legacy Brave/Puppeteer precedence while pinning provider resolution
 * to one immutable registry generation. Never launches browsers or writes data.
 */
@Injectable()
export class BrowserSelectionService {
  constructor(private readonly browserManager: BrowserManager) {}

  select(config: BrowserConfigInput,
    defaults: { readonly profileBasePath: string; readonly executablePath?: string }): SelectedBrowser {
    const registry = this.browserManager.snapshot();
    const settings = resolveBrowserSettings(config, defaults, registry);
    // The direct-ID lookup intentionally excludes installed versions. Managed selection
    // resolves the durable exact reference in the same registry, never a bare ID.
    const provider = registry.resolveProvider(settings.type);
    const reference = registry.resolveReference(provider.descriptor.reference).descriptor.reference;
    return Object.freeze({ settings, driver: registry.resolve(settings.type), registry, reference });
  }

  resolve(config: BrowserConfigInput,
    defaults: { readonly profileBasePath: string; readonly executablePath?: string }): ResolvedBrowserSettings {
    return this.select(config, defaults).settings;
  }
}
