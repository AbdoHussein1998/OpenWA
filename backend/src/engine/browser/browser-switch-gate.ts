import { ConflictException, Injectable } from '@nestjs/common';
import { assertBrowserSwitchAdmissionAllowed } from './compatibility/browser-switch-restore';

/** Process-local fence used while an administrator drains engines for browser migration.
 * Kept in the global EngineModule so session starts and reconnects see the same generation.
 * This is NOT a distributed lock; browser switch API rejects live remote ownership separately.
 */
@Injectable()
export class BrowserSwitchGate {
  private operation: string | null = null;
  private inFlightStarts = 0;
  private inFlightProxyAllocations = 0;
  private maintenanceBusy = false;

  get switching(): boolean { return this.maintenanceBusy; }

  /** Serialize administrative mutations across both historical switch strategies. */
  reserveMaintenance(): () => void {
    // No distributed maintenance protocol yet: never allow a local gate to authorize
    // browser replacement or credential purge while tracked runtime fencing is active.
    if (process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED === 'true')
      throw new ConflictException({code:'PROXY_SHARED_MAINTENANCE_REQUIRED'});
    if (this.maintenanceBusy || this.draining || this.inFlightProxyAllocations !== 0)
      throw new ConflictException('Browser switch operation already running');
    this.maintenanceBusy = true;
    let released = false;
    return () => { if (!released) { released = true; this.maintenanceBusy = false; } };
  }

  /** Shared local admission; many creations may queue for the DB lock together.
   * Not a distributed fence: managed allocation remains boot-disabled until one exists.
   */
  reserveProxyAllocation(): () => void {
    if (this.maintenanceBusy) throw new ConflictException({ code: 'LIFECYCLE_BUSY' });
    this.assertStartAllowed();
    this.inFlightProxyAllocations++;
    let released = false;
    return () => { if (!released) { released = true; this.inFlightProxyAllocations--; } };
  }

  get draining(): boolean { return this.operation !== null; }

  begin(operation: string): void {
    if (this.operation !== null) throw new ConflictException('A browser activation is already draining sessions');
    if (this.inFlightStarts !== 0 || this.inFlightProxyAllocations !== 0) throw new ConflictException('Session start, reconnect or proxy allocation is already in flight; retry browser activation after it completes');
    this.operation = operation;
  }

  end(operation: string): void {
    if (this.operation === operation) this.operation = null;
  }

  /** Atomic (synchronous) reservation spanning the claim and browser initialization awaits. */
  reserveStart(): () => void {
    this.assertStartAllowed();
    this.inFlightStarts++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlightStarts--;
    };
  }

  assertStartAllowed(): void {
    if (this.draining) {
      throw new ConflictException('WhatsApp session starts are paused for controlled browser activation');
    }
    try { assertBrowserSwitchAdmissionAllowed(); }
    catch { throw new ConflictException({ code: 'BROWSER_SWITCH_RECOVERY_REQUIRED' }); }
  }
}
