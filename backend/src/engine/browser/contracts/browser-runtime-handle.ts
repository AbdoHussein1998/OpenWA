import type { BrowserPackageReference } from './browser-package-reference';
import type { BrowserRuntimeKind } from './browser-provider-descriptor';

/** Process/container ownership is separate from the CDP socket's lifetime. */
export interface BrowserRuntimeOwnership {
  readonly sessionId: string;
  /** Opaque, session-scoped ownership token: MUST NOT be logged or serialized. */
  readonly ownerToken: string;
  readonly launcherPid?: number;
  readonly browserPid?: number;
  readonly containerId?: string;
}

export interface BrowserCdpConnection {
  readonly mode: 'cdp';
  /** Trusted, private endpoint. Never accept an arbitrary user-provided URL. */
  readonly browserWSEndpoint: string;
}

/**
 * Applies only to separately managed CDP/container processes. Direct Chromium
 * launch remains owned by whatsapp-web.js and its existing Puppeteer browser.
 * Closing CDP does NOT prove that the browser process has exited.
 */
export interface ManagedBrowserHandle {
  readonly reference: BrowserPackageReference;
  readonly runtimeKind: Exclude<BrowserRuntimeKind, 'chromium-direct'>;
  readonly connection: BrowserCdpConnection;
  readonly ownership: BrowserRuntimeOwnership;
  isAlive(): Promise<boolean>;
  stop(reason: string): Promise<void>;
  dispose(): Promise<void>;
  /** I5c extension: verified process-group stop before session profile lease release. */
  stopAndVerify?(): Promise<void>;
}
