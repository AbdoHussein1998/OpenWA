import type { BrowserRuntimeKind } from '../browser/contracts';

/** Existing durable ledger formats. New formats require an explicit recovery policy. */
export type TrackedEngineRuntimeKind = 'baileys' | 'chromium-direct' | 'managed-cdp';

/** An admission identity, read without launching a runtime or accessing session credentials. */
export interface EngineRuntimeDescriptor {
  readonly runtimeKind: BrowserRuntimeKind | null;
  readonly retirementKind: TrackedEngineRuntimeKind | null;
  readonly key: string;
}

export interface EngineRuntimeAttemptIdentity {
  readonly id: string;
  readonly sessionId: string;
  readonly ownerId: string;
  readonly incarnation: string;
  readonly providerId: string;
  readonly lifecycleGeneration: number;
  readonly containmentIdentity: string;
}

export type RetirementOutcome =
  | { readonly status: 'verified'; readonly reference: string }
  | { readonly status: 'unverified'; readonly cause: unknown }
  | { readonly status: 'unsupported' };

export interface EngineRetirementHandle {
  readonly attemptId: string;
  retire(): Promise<RetirementOutcome>;
}

/** Captures only the adapter instance that owns the local runtime. The session
 * owner binds it to the retained engine and persists proof against its reservation. */
export interface EngineInstanceRuntime {
  captureRuntimeRetirement(identity: string): EngineRetirementHandle | undefined;
}

export function localRetirement(handle: { attemptId: string; retire(): Promise<void> }): EngineRetirementHandle {
  return {
    attemptId: handle.attemptId,
    async retire() {
      try {
        await handle.retire();
        return { status: 'verified', reference: handle.attemptId };
      } catch (cause) {
        return { status: 'unverified', cause };
      }
    },
  };
}
