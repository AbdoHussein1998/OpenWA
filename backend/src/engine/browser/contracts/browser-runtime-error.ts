export const BROWSER_PLATFORM_ERROR_CODES = [
  'PROVIDER_NOT_INSTALLED',
  'PROVIDER_VERSION_MISMATCH',
  'RUNTIME_UNSUPPORTED',
  'INCOMPATIBLE_WEB_APIS',
  'PROFILE_IN_USE',
  'PROFILE_STRATEGY_UNSUPPORTED',
  'CDP_UNAVAILABLE',
  'BINARY_UNVERIFIED',
  'BROWSER_PREPARATION_FAILED',
] as const;

export type BrowserPlatformErrorCode = (typeof BROWSER_PLATFORM_ERROR_CODES)[number];

/**
 * Safe semantic failure boundary for later orchestration/HTTP translation.
 * Caller-provided diagnostics may include filesystem paths, tokens, CDP URLs,
 * license keys or proxy credentials: never concatenate those into messages.
 */
export class BrowserPlatformError extends Error {
  readonly name = 'BrowserPlatformError';

  constructor(
    readonly code: BrowserPlatformErrorCode,
    readonly providerId?: string,
  ) {
    super(`Browser runtime operation failed (${code})`);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
