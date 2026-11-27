import type { BrowserProviderDescriptor } from '../contracts/browser-provider-descriptor';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';
import type { BrowserOwnedManagedWhatsAppSessionFactory } from './browser-owned-managed-whatsapp-session';

/**
 * I5e opt-in, backend-owned session injection. This is NOT a browser preference,
 * manifest field, environment variable or public API input. Only the future
 * exact-version switch service may construct and pass this binding to the engine.
 */
export interface BrowserManagedWhatsAppBinding {
  readonly factory: BrowserOwnedManagedWhatsAppSessionFactory;
  readonly descriptor: BrowserProviderDescriptor;
  readonly reference: InstalledBrowserReference;
}

/** Fail before creating the adapter when a switch transaction supplied a stale pin. */
export function assertManagedWhatsAppBinding(binding: BrowserManagedWhatsAppBinding): void {
  const { factory, descriptor, reference } = binding;
  if (!factory || typeof factory.open !== 'function' ||
      !descriptor || !reference || reference.origin !== 'installed-package' ||
      descriptor.reference.origin !== 'installed-package' ||
      descriptor.reference.providerId !== reference.providerId ||
      descriptor.reference.version !== reference.version ||
      descriptor.reference.artifactSha256 !== reference.artifactSha256 ||
      descriptor.runtimeKind !== 'managed-cdp' ||
      descriptor.profileKind !== 'isolated-volume') {
    throw new Error('MANAGED_CDP_WHATSAPP_BINDING_INVALID');
  }
}
