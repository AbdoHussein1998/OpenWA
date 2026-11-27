import type { BrowserVerifiedNetworkCapability } from './browser-network-capability';
import type { BrowserPackageReference } from './browser-package-reference';

/** A declared feature is not proof of support. Each check needs independent evidence. */
export type BrowserCompatibilityCheckId =
  | 'executable-present'
  | 'binary-integrity'
  | 'runtime-launch'
  | 'runtime-health'
  | 'runtime-safe-shutdown'
  | 'cdp-target-control'
  | 'cdp-transport'
  | 'navigation'
  | 'websocket-network'
  | 'service-worker'
  | 'indexeddb-indexes'
  | 'indexeddb-transactions'
  | 'storage-persistence'
  | 'storage-local-access'
  | 'dom-and-web-apis'
  | 'indexeddb-persistence'
  | 'whatsapp-web-initialize'
  | 'whatsapp-authentication'
  | 'whatsapp-session-restoration';

export type BrowserCompatibilityCheckStatus = 'not-tested' | 'passed' | 'failed' | 'unsupported';

export interface BrowserCompatibilityCheck {
  readonly id: BrowserCompatibilityCheckId;
  readonly status: BrowserCompatibilityCheckStatus;
  /** Safe diagnostic code; must not contain credentials or remote CDP URLs. */
  readonly reasonCode?: string;
}

/**
 * An independently produced, version-scoped report. Only a trusted verifier
 * (not a plugin's self-declared capabilities) may grant activation readiness.
 * A report for one version must NEVER authorize a different provider version.
 */
export interface BrowserCompatibilityResult {
  readonly reference: BrowserPackageReference;
  readonly verifierVersion: string;
  readonly checkedAt: string;
  readonly whatsappWebJsVersion: string;
  readonly checks: readonly BrowserCompatibilityCheck[];
  /** Trusted evidence only; absence is unknown, not supported. */
  readonly networkCapabilities?: readonly BrowserVerifiedNetworkCapability[];
  readonly readiness: 'not-tested' | 'blocked' | 'candidate' | 'verified';
}
