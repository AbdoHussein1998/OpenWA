import { Injectable, OnModuleInit, Inject, Optional } from '@nestjs/common';
import { BROWSER_PACKAGE_STORE, type BrowserPackageStore,
  FilesystemBrowserPackageStore } from '../package-store';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';
import { assertBrowserSwitchAdmissionAllowed } from '../compatibility/browser-switch-restore';
import { BrowserV2SwitchJournalStore } from '../compatibility/browser-v2-switch-journal';
import { createBrowserV2ReadinessProjection } from '../compatibility/browser-v2-readiness-projection';
import { BrowserManagedRuntimePlatform } from './browser-managed-runtime-platform';
import { BrowserManager } from '../browser.manager';
import type { BrowserManagedWhatsAppBinding } from './browser-managed-whatsapp-binding';

function same(a: InstalledBrowserReference | null, b: InstalledBrowserReference): boolean {
  return !!a && a.providerId === b.providerId && a.version === b.version &&
    a.artifactSha256 === b.artifactSha256;
}

/**
 * Production selection is resolved at startup, not from a request or browser
 * manifest. A pending durable switch journal takes precedence over the previous
 * committed pointer during restart/rollback. Any inconsistency fails CLOSED for
 * WhatsApp engine creation while leaving the ADMIN recovery endpoints available.
 */
@Injectable()
export class BrowserV2RuntimeSelector implements OnModuleInit {
  private initialized = false;
  private initialization?: Promise<void>;
  private failure: Error | undefined;
  private selected: BrowserManagedWhatsAppBinding | undefined;
  private selectedReference: InstalledBrowserReference | null = null;

  constructor(@Inject(BROWSER_PACKAGE_STORE) private readonly packages: BrowserPackageStore,
    private readonly runtime: BrowserManagedRuntimePlatform,
    @Optional() private readonly registry?: BrowserManager) {}

  async onModuleInit(): Promise<void> { await this.initialize(); }

  initialize(): Promise<void> {
    return this.initialization ??= this.initializeOnce();
  }

  private async initializeOnce(): Promise<void> {
    try {
      assertBrowserSwitchAdmissionAllowed();
      const journal = new BrowserV2SwitchJournalStore().read();
      const active = await this.packages.getActiveReference();
      let wanted: InstalledBrowserReference | null = active;
      let expectedReport: string | undefined;
      if (journal) {
        const pins = [journal.previousProvider, journal.targetProvider];
        const v2 = pins.filter(pin => pin.reference.origin === 'installed-package');
        if (v2.length && active && !v2.some(pin => same(active, pin.reference as InstalledBrowserReference)))
          throw new Error('V2_ACTIVE_POINTER_JOURNAL_MISMATCH');
        const useTarget = ['restarting', 'awaiting-verification', 'verified'].includes(journal.phase);
        const pin = useTarget ? journal.targetProvider : journal.previousProvider;
        wanted = pin.reference.origin === 'installed-package'
          ? pin.reference as InstalledBrowserReference : null;
        expectedReport = pin.compatibilityReportSha256;
      }
      this.selectedReference = wanted;
      if (wanted) {
        if (process.env.BROWSER_V2_ACTIVATION_ENABLED !== 'true')
          throw new Error('V2_RUNTIME_ACTIVATION_DISABLED');
        if (process.platform !== 'linux' || process.env.BROWSER_PACKAGE_CLUSTER_MODE === 'true')
          throw new Error('V2_RUNTIME_PLATFORM_OR_CLUSTER_UNSUPPORTED');
        if (!(this.packages instanceof FilesystemBrowserPackageStore))
          throw new Error('V2_RUNTIME_STORE_UNSUPPORTED');
        if (this.registry) {
          this.registry.reloadInstalled();
          const entry = this.registry.snapshot().resolveReference(wanted);
          if (entry.packageState !== 'compatible' || entry.descriptor.runtimeKind !== 'managed-cdp' ||
              entry.descriptor.profileKind !== 'isolated-volume') throw new Error('V2_SELECTED_PACKAGE_INVALID');
        }
        const root = this.packages.paths.root;
        const reportReader = createBrowserV2ReadinessProjection(root);
        if (!reportReader) throw new Error('V2_TRUSTED_REPORT_NOT_CONFIGURED');
        const record = await this.packages.get(wanted.providerId, wanted.version);
        if (!record || record.state !== 'compatible' || record.runtimeKind !== 'managed-cdp' ||
            record.profileKind !== 'isolated-volume' || !record.compatibility ||
            !same(record.reference, wanted) ||
            (expectedReport && record.compatibility.reportSha256 !== expectedReport))
          throw new Error('V2_SELECTED_PACKAGE_INVALID');
        const view = await reportReader.view(record);
        if (!view.securityReadiness || !view.trustedReportAvailable ||
            !['ready', 'ready-with-warnings'].includes(view.status))
          throw new Error('V2_SELECTED_SECURITY_EVIDENCE_INVALID');
        this.selected = await this.runtime.productionBinding(wanted, reportReader, view.warnings);
      }
    } catch (error) {
      this.failure = error instanceof Error ? error : new Error('V2_RUNTIME_SELECTION_FAILED');
    } finally { this.initialized = true; }
  }

  /** A broken active pointer must never silently fall back to Brave/Chromium. */
  getManagedBinding(): BrowserManagedWhatsAppBinding | undefined {
    if (!this.initialized) throw new Error('V2_RUNTIME_SELECTION_NOT_INITIALIZED');
    if (this.failure) throw new Error(`V2_RUNTIME_SELECTION_BLOCKED: ${this.failure.message}`);
    if (this.selectedReference && this.registry) {
      const entry = this.registry.snapshot().resolveReference(this.selectedReference);
      if (entry.packageState !== 'compatible') throw new Error('V2_SELECTED_PACKAGE_INVALID');
    }
    return this.selected;
  }

  getStatus(): { initialized: boolean; ready: boolean; errorCode?: string;
    reference: InstalledBrowserReference | null } {
    return { initialized: this.initialized, ready: this.initialized && !this.failure,
      ...(this.failure ? { errorCode: this.failure.message } : {}), reference: this.selectedReference };
  }
}
