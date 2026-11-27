import type { BrowserRuntimeKind } from './browser-provider-descriptor';

/**
 * Stable OS process identity captured by a TRUSTED launcher. The PID alone is
 * not sufficient: it may be reused after a crash. The birth identity must be
 * supplied by the host inspector (e.g. OS process creation time/start ticks).
 * Never accept these values from an uploaded browser manifest.
 */
export interface BrowserProcessBirthIdentity {
  readonly pid: number;
  readonly birthId: string;
  readonly commandLine: string;
}

export interface BrowserInspectedProcess extends BrowserProcessBirthIdentity {
  readonly parentPid: number;
}

export interface BrowserContainerBirthIdentity {
  readonly id: string;
  /** Opaque runtime/container creation ID; container name is not sufficient. */
  readonly birthId: string;
}

/** Browser wrapper, actual browser and container are independent resources. */
export interface BrowserOwnedProcessHandle {
  readonly runtimeKind: Exclude<BrowserRuntimeKind, 'chromium-direct'>;
  readonly sessionId: string;
  /** Secret, exclusive profile-lease generation; never write to logs. */
  readonly ownerToken: string;
  /** Trusted profile/volume identity, not a path supplied by a browser plugin. */
  readonly profileIdentity: string;
  readonly launcher?: BrowserProcessBirthIdentity;
  readonly browser?: BrowserProcessBirthIdentity;
  readonly container?: BrowserContainerBirthIdentity;
}

/** A failed or partial process enumeration must never be treated as shutdown. */
export interface BrowserProcessInventory {
  readonly complete: boolean;
  readonly records: readonly BrowserInspectedProcess[];
}

/**
 * Only the backend's trusted launcher and lease store may implement this.
 * Browser plugins must not be able to supply an inspector or attest themselves.
 * An attestation must tie the exact process/container birth identities to the
 * session and lease; an uploaded manifest's claims are not evidence.
 */
export interface BrowserRuntimeOwnershipVerifier {
  assertCurrentLease(sessionId: string, ownerToken: string, profileIdentity: string): Promise<void>;
  /** Must attest the exact endpoint belongs to the captured trusted launch. */
  attestTrustedLaunch(handle: BrowserOwnedProcessHandle, cdpEndpoint: string): Promise<void>;
  inspectProcesses(): Promise<BrowserProcessInventory>;
  inspectContainer?(id: string): Promise<BrowserContainerBirthIdentity | null>;
}

export interface BrowserRuntimeProcessStatus {
  readonly sessionId: string;
  readonly browserRunning: boolean;
  readonly launcherRunning: boolean;
  readonly containerRunning: boolean;
  readonly trackedProcessCount: number;
}
