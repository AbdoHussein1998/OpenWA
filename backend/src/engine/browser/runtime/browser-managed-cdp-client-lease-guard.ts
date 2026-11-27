import type { ManagedCdpWhatsAppHandoff } from './browser-managed-cdp-whatsapp-handoff';

/** The minimal whatsapp-web.js Client operations used by the managed-CDP guard. */
export interface ManagedCdpClientLifecycle {
  initialize(): Promise<unknown>;
  destroy(): Promise<unknown>;
}

export interface ManagedCdpCloseOutcome {
  readonly verifiedStopped: true;
  readonly leaseReleased: true;
  /** Browser ownership can be safe even if Puppeteer's CDP destroy timed out. */
  readonly clientDestroyWarning?: string;
}

/**
 * I5c opt-in lifecycle primitive. It MUST be constructed only after the
 * trusted handoff has successfully created a managed browser and the caller
 * holds the real filesystem profile lease. The handoff's open failure is NOT
 * safe for automatic lease release: native launch may have become uncertain.
 *
 * Nothing in the production browser selector invokes this guard yet. Only
 * the trusted owner may call `releaseLease`, after native verified-stop.
 */
export class BrowserManagedCdpClientLeaseGuard {
  private initializeStarted = false;
  private destroyAttempted = false;
  private verifiedStopped = false;
  private leaseReleased = false;
  private destroyWarning?: string;
  private closing?: Promise<ManagedCdpCloseOutcome>;

  constructor(
    private readonly client: ManagedCdpClientLifecycle,
    private readonly handoff: ManagedCdpWhatsAppHandoff,
    private readonly releaseLease: () => Promise<void>,
    private readonly destroyGraceMs: number = 5_000,
  ) {
    if (!Number.isSafeInteger(destroyGraceMs) || destroyGraceMs < 1 || destroyGraceMs > 30_000) {
      throw new Error('MANAGED_CDP_DESTROY_BUDGET_INVALID');
    }
  }

  async initialize(): Promise<void> {
    if (this.initializeStarted || this.closing || this.leaseReleased) {
      throw new Error('MANAGED_CDP_CLIENT_GENERATION_ALREADY_USED');
    }
    this.initializeStarted = true;
    try {
      await this.client.initialize();
      // The client may finish initializing after a concurrent disconnect or
      // forced teardown. Never publish a stale READY from this generation.
      if (this.closing || this.destroyAttempted || this.leaseReleased) {
        throw new Error('MANAGED_CDP_CLIENT_CLOSED_DURING_INIT');
      }
    } catch (initError) {
      try { await this.close(); }
      catch (stopError) { throw new AggregateError([initError, stopError], 'MANAGED_CDP_INIT_AND_STOP_FAILED'); }
      throw initError;
    }
  }

  /**
   * Close CDP (bounded), verify the native browser's process group is absent,
   * THEN release the profile lease. A CDP disconnect is never sufficient.
   * Concurrent callers share one in-flight close, and a failed verified-stop
   * may be retried without calling client.destroy() a second time.
   */
  close(): Promise<ManagedCdpCloseOutcome> {
    if (!this.closing) {
      const pending = this.closeOnce();
      this.closing = pending;
      void pending.catch(() => undefined).finally(() => {
        if (this.closing === pending && !this.leaseReleased) this.closing = undefined;
      });
    }
    return this.closing;
  }

  private async closeOnce(): Promise<ManagedCdpCloseOutcome> {
    if (!this.destroyAttempted) {
      this.destroyAttempted = true;
      const destroy = Promise.resolve().then(() => this.client.destroy());
      // A timed-out destroy can reject later; never leave it unobserved.
      void destroy.catch(() => undefined);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          destroy,
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(new Error('CLIENT_CDP_DESTROY_TIMEOUT')), this.destroyGraceMs);
          }),
        ]);
      } catch (error) {
        this.destroyWarning = String(error);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    }
    if (!this.verifiedStopped) {
      // A failed verification MUST leave the lease held, including on timeout.
      await this.handoff.stopAndVerify();
      this.verifiedStopped = true;
    }
    if (!this.leaseReleased) {
      await this.releaseLease();
      this.leaseReleased = true;
    }
    return Object.freeze({ verifiedStopped: true as const, leaseReleased: true as const,
      ...(this.destroyWarning ? { clientDestroyWarning: this.destroyWarning } : {}) });
  }
}
