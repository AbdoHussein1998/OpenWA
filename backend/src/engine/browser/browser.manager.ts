import { Injectable } from '@nestjs/common';
import type { BrowserType } from './browser.types';
import { BUILT_IN_DRIVERS } from './registry/built-in-browser.registry';
import { browserReferenceKey, installedRegistryEntry, type BrowserRegistryEntry, type BrowserPackageCatalog } from './registry/browser-registry-entry';
import type { BrowserPackageReference } from './contracts/browser-package-reference';
import { ManifestBrowserDriver, readInstalledBrowserDrivers } from './browser-driver-plugin';
import type { BrowserInterface } from './interfaces/browser.interface';
import type { BrowserExecutableMatcher } from './browser-process-identity';
import { ChromiumRuntimeProvider } from './providers/chromium-direct/chromium-runtime.provider';
import type { BrowserProviderDescriptor, BrowserRuntimeProvider } from './contracts';

/**
 * Public metadata for a trusted browser driver compiled into this backend.
 * Availability and executable paths are deliberately not claimed here; runtime
 * probes and the Infrastructure API belong to later phases.
 */
export interface BrowserDriverDescriptor {
  readonly type: BrowserType;
  readonly displayName: string;
  readonly source: 'built-in' | 'installed';
}

/**
 * Immutable registry view: every read belongs to one atomic publication.
 * Maps stay private in the closure, so a consumer cannot mutate membership.
 */
export interface BrowserRegistrySnapshot {
  readonly generation: number;
  readonly entries: readonly BrowserRegistryEntry[];
  readonly packageCatalogError?: string;
  resolveReference(reference: BrowserPackageReference): BrowserRegistryEntry;
  readonly descriptors: readonly BrowserDriverDescriptor[];
  readonly providerDescriptors: readonly BrowserProviderDescriptor[];
  readonly processMatchers: readonly BrowserExecutableMatcher[];
  has(type: string): boolean;
  resolve(type: BrowserType): BrowserInterface;
  resolveProvider(type: BrowserType): BrowserRuntimeProvider;
}

/** Read-only contract used by browser settings, adapters and profile ownership. */
export interface BrowserProviderRegistry {
  snapshot(): BrowserRegistrySnapshot;
  has(type: string): boolean;
  resolve(type: BrowserType): BrowserInterface;
  getBrowser(type: BrowserType): BrowserInterface;
  getAllProcessMatchers(): readonly BrowserExecutableMatcher[];
}

/**
 * Registry for trusted drivers, never browser processes. Nest owns the production
 * instance; direct legacy callers share one lazily constructed compatibility instance.
 * A direct manifest reload failure preserves the previous generation; package catalog failures block installed references.
 */
@Injectable()
export class BrowserManager implements BrowserProviderRegistry {
  private current!: BrowserRegistrySnapshot;
  private readonly history = new Map<string, BrowserExecutableMatcher>();

  private readonly unsubscribe?: () => void;
  private packageCatalogDirty = false;

  // EngineModule supplies the durable store; standalone constructors remain direct-only.
  constructor(private readonly packageCatalog?: BrowserPackageCatalog) {
    this.reloadInstalled();
    // Coalesce store writes. The next registry read publishes a complete generation
    // synchronously, outside the store mutation lock.
    this.unsubscribe = packageCatalog?.subscribeCatalog(() => { this.packageCatalogDirty = true; });
  }

  onModuleDestroy(): void { this.unsubscribe?.(); }

  /** Reload declarative manifests atomically. Never load uploaded JavaScript. */
  reloadInstalled(): void {
    const browsers = new Map<BrowserType, BrowserInterface>();
    const descriptors: BrowserDriverDescriptor[] = [];
    const providers = new Map<BrowserType, BrowserRuntimeProvider>();
    const providerDescriptors: BrowserProviderDescriptor[] = [];
    const historicalCandidates: Array<{ key: string; matcher: BrowserExecutableMatcher }> = [];

    const register = (driver: BrowserInterface, descriptor: BrowserDriverDescriptor,
      provider: BrowserRuntimeProvider, historyKey: string): void => {
      if (browsers.has(driver.type)) throw new Error(`Duplicate browser driver: ${driver.type}`);
      browsers.set(driver.type, driver);
      descriptors.push(Object.freeze({ ...descriptor }));
      providers.set(driver.type, provider);
      providerDescriptors.push(provider.descriptor);
      historicalCandidates.push({ key: historyKey, matcher: driver });
    };

    for (const { driver, displayName } of BUILT_IN_DRIVERS) {
      if (!/^[a-z][a-z0-9-]{2,39}$/.test(driver.type)) throw new Error('Invalid built-in browser registration');
      const descriptor: BrowserDriverDescriptor = { type: driver.type, displayName, source: 'built-in' };
      register(driver, descriptor, new ChromiumRuntimeProvider(driver, {
        displayName, source: 'built-in',
      }), `built-in:${driver.type}`);
    }

    const installed = readInstalledBrowserDrivers(); // May throw: no publication yet.
    for (const manifest of installed) {
      const driver = new ManifestBrowserDriver(manifest);
      const provider = new ChromiumRuntimeProvider(driver, {
        displayName: manifest.displayName, source: 'installed',
        supportedPlatforms: Object.keys(manifest.paths ?? {})
          .filter((os): os is 'win32' | 'linux' | 'darwin' =>
            os === 'win32' || os === 'linux' || os === 'darwin')
          .map(os => ({ os, arch: 'any' as const })),
      });
      register(driver, { type: manifest.type, displayName: manifest.displayName, source: 'installed' },
        provider, `installed:${manifest.type}:${JSON.stringify(manifest)}`);
    }

    const entries: BrowserRegistryEntry[] = providerDescriptors.map(descriptor => Object.freeze({
      descriptor, readiness: 'host-check-required' as const, verifiedNetworkSupport: 'unknown' as const,
    }));
    let packageCatalogError: string | undefined;
    if (this.packageCatalog) {
      try {
        const candidates = this.packageCatalog.listRecords().filter(record => record.installDirectory !== null).map(installedRegistryEntry);
        const versions = new Set<string>();
        for (const entry of candidates) {
          const ref = entry.descriptor.reference;
          const release = JSON.stringify([ref.providerId, ref.version]);
          if (browsers.has(ref.providerId) || versions.has(release)) throw new Error('PACKAGE_CATALOG_COLLISION');
          versions.add(release);
        }
        entries.push(...candidates);
        providerDescriptors.push(...candidates.map(entry => entry.descriptor));
      } catch {
        // Keep direct recovery available, but never expose a partially read or stale installed catalog.
        packageCatalogError = 'PACKAGE_CATALOG_UNAVAILABLE';
      }
    }
    const exact = new Map(entries.map(entry => [browserReferenceKey(entry.descriptor.reference), entry]));

    // Matchers for previously trusted driver definitions remain available for
    // process/profile cleanup after the selectable catalog changes. Identity is
    // still insufficient for termination; lease, exact profile, marker and tree
    // checks remain mandatory in BrowserProfileManager.
    const history = new Map(this.history);
    for (const { key, matcher } of historicalCandidates) {
      if (!history.has(key)) history.set(key, matcher);
    }
    const snapshot = Object.freeze({
      generation: (this.current?.generation ?? 0) + 1,
      entries: Object.freeze(entries),
      ...(packageCatalogError ? { packageCatalogError } : {}),
      resolveReference: (reference: BrowserPackageReference) => {
        if (reference.origin === 'installed-package' && packageCatalogError) throw new Error(packageCatalogError);
        const entry = exact.get(browserReferenceKey(reference));
        if (!entry) throw new Error('BROWSER_REFERENCE_NOT_REGISTERED');
        return entry;
      },
      descriptors: Object.freeze(descriptors),
      providerDescriptors: Object.freeze(providerDescriptors),
      processMatchers: Object.freeze([...history.values()]),
      has: (type: string) => browsers.has(type),
      resolve: (type: BrowserType) => {
        const driver = browsers.get(type);
        if (!driver) throw new Error(`Browser '${String(type)}' is not registered`);
        return driver;
      },
      resolveProvider: (type: BrowserType) => {
        const provider = providers.get(type);
        if (!provider) throw new Error(`Browser '${String(type)}' is not registered`);
        return provider;
      },
    }) satisfies BrowserRegistrySnapshot;

    // One atomic publication for the V1 and P1 views. A failure above leaves the
    // previous direct generation and matchers untouched.
    this.history.clear();
    for (const [key, matcher] of history) this.history.set(key, matcher);
    this.current = snapshot;
    this.packageCatalogDirty = false;
  }

  private invalidateInstalledCatalog(): void {
    const old = this.current;
    this.current = Object.freeze({ ...old, generation: old.generation + 1,
      packageCatalogError: 'PACKAGE_CATALOG_UNAVAILABLE',
      entries: Object.freeze(old.entries.filter(e => e.descriptor.reference.origin !== 'installed-package')),
      providerDescriptors: Object.freeze(old.providerDescriptors.filter(d => d.reference.origin !== 'installed-package')),
      resolveReference: (reference: BrowserPackageReference) => {
        if (reference.origin === 'installed-package') throw new Error('PACKAGE_CATALOG_UNAVAILABLE');
        return old.resolveReference(reference);
      },
    });
  }

  snapshot(): BrowserRegistrySnapshot {
    if (this.packageCatalogDirty) {
      this.packageCatalogDirty = false;
      try { this.reloadInstalled(); }
      catch { this.invalidateInstalledCatalog(); }
    }
    return this.current;
  }
  has(type: string): boolean { return this.snapshot().has(type); }
  list(): readonly BrowserDriverDescriptor[] { return this.snapshot().descriptors; }
  listProviders(): readonly BrowserProviderDescriptor[] { return this.snapshot().providerDescriptors; }
  resolveProvider(type: BrowserType): BrowserRuntimeProvider { return this.snapshot().resolveProvider(type); }
  resolve(type: BrowserType): BrowserInterface { return this.snapshot().resolve(type); }
  getBrowser(type: BrowserType): BrowserInterface { return this.snapshot().resolve(type); }
  getAllProcessMatchers(): readonly BrowserExecutableMatcher[] { return this.snapshot().processMatchers; }
}

// Only for direct legacy constructors/test fixtures that do not use Nest DI.
// Production factories, plugins and controllers receive EngineModule's instance.
let legacyBrowserManager: BrowserManager | undefined;
export function getLegacyBrowserManager(): BrowserManager {
  return legacyBrowserManager ?? (legacyBrowserManager = new BrowserManager());
}
