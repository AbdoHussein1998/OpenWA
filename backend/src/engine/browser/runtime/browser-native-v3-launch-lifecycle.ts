import { createHash } from 'node:crypto';
import type { BrowserRuntimeFactory } from './browser-runtime-factory';
import type { NativeSupervisorControl } from '../platform/native-supervisor-control';

export type NativeV3Reservation = Awaited<ReturnType<BrowserRuntimeFactory['reserveNativeV3Attempt']>>;

/** Internal correlation contract, never a request DTO or an execution grant. */
export interface NativeV3LaunchRequest {
  readonly bindingSha256: string;
  readonly identity: Readonly<{
    attemptId: string; ownerToken: string; sessionId: string; profileIdentity: string;
    providerId: string; version: string; artifactSha256: string;
    manifestSha256: string; entrypointSha256: string; proxyMode: 'none' | 'host-private-channel-v1';
    executablePath: string;
  }>;
}

/** Development seam for exercising the application/native lifecycle contract.
 * No production implementation exists. A real implementation MUST independently
 * verify artifact/file pinning, native sandboxing, networking, supervisor binary
 * and IPC ownership before execution. Never use a fixture to attest a browser. */
export interface NativeV3LifecycleTestPort {
  open(request: NativeV3LaunchRequest): Promise<NativeSupervisorControl>;
}

/** Non-production lifecycle exercise, not bound to NestJS, HTTP, or a runtime
 * selector. The digest correlates messages with the exact attempt; it is not
 * authentication or security attestation. Only synthetic scopes may be used. */
export async function exerciseNativeV3LaunchLifecycle(reservation: NativeV3Reservation,
  port: NativeV3LifecycleTestPort): Promise<Readonly<{
    executionAuthorized: false;
    diagnosticPid: number;
    stopAndRelease(): Promise<void>;
  }>> {
  const { attempt, lease, executablePath } = reservation;
  if (reservation.executionAuthorized !== false || attempt.ownerToken !== lease.ownerToken ||
      attempt.sessionId !== lease.sessionId || attempt.profileIdentity !== lease.profileIdentity)
    throw new Error('V3_NATIVE_ATTEMPT_IDENTITY_MISMATCH');
  const identity = Object.freeze({ attemptId: attempt.attemptId, ownerToken: attempt.ownerToken,
    sessionId: attempt.sessionId, profileIdentity: attempt.profileIdentity,
    providerId: attempt.reference.providerId, version: attempt.reference.version,
    artifactSha256: attempt.reference.artifactSha256, manifestSha256: attempt.manifestSha256,
    entrypointSha256: attempt.entrypointSha256, proxyMode: attempt.proxyMode, executablePath });
  const bindingSha256 = createHash('sha256').update(JSON.stringify(identity), 'utf8').digest('hex');
  // Exactly one dispatch per attempt. Any failure after dispatch is ambiguous;
  // do not turn an IPC error into a no-launch proof or invoke a fallback.
  await attempt.claimLaunch();
  const control = await port.open(Object.freeze({ identity, bindingSha256 }));
  let diagnosticPid: number;
  try {
    if (control.bindingSha256 !== bindingSha256) throw new Error('V3_NATIVE_CONTROL_BINDING_MISMATCH');
    ({ diagnosticPid } = await control.ready());
  } catch (error) {
    // On invalid binding or startup failure, never issue a correlated stop for
    // an unknown generation. Close only the private channel we just opened.
    // EOF asks its owner to tear down; preserve the lease regardless.
    control.abandonUnverified();
    throw error;
  }
  try { await attempt.assertCurrent(); }
  catch (error) {
    // This private channel belongs to the exact attempt; request teardown but
    // retain the durable fence if application ownership has changed.
    try { await control.stopAndVerify(); } catch { /* retain original error */ }
    throw error;
  }
  let closing: Promise<void> | undefined;
  return Object.freeze({ executionAuthorized: false as const, diagnosticPid,
    // The lease rechecks the complete expected marker before and after stop.
    // On any failure retain the record; retry requires explicit reconciliation.
    stopAndRelease: () => closing ??= (async () => {
      try { await attempt.releaseAfterVerifiedStop(() => control.stopAndVerify()); }
      catch (error) {
        // Stop the owned scope even if a changed journal prevents lease cleanup.
        try { await control.stopAndVerify(); } catch { /* retain original error */ }
        throw error;
      }
    })(),
  });
}
