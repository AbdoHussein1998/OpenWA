import { BrowserPlatformError } from './contracts/browser-runtime-error';

/**
 * Preparation-only CDP policy. In P4 all CDP endpoints MUST be issued by a
 * trusted local launcher or a backend-controlled local container relay.
 * An uploaded manifest or user-provided URL must never reach this boundary.
 * No network connection is made here. Remote CDP remains disabled.
 */
export function assertLocalBrowserCdpEndpoint(endpoint: string): void {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) {
    throw new BrowserPlatformError('CDP_UNAVAILABLE');
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new BrowserPlatformError('CDP_UNAVAILABLE');
  }
  if (
    !['ws:', 'wss:'].includes(parsed.protocol) ||
    !['127.0.0.1', '[::1]'].includes(parsed.hostname) ||
    !parsed.port ||
    parsed.username || parsed.password || parsed.search || parsed.hash ||
    endpoint.includes('\\') || endpoint.includes('@') ||
    !parsed.pathname.startsWith('/')
  ) {
    throw new BrowserPlatformError('CDP_UNAVAILABLE');
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new BrowserPlatformError('CDP_UNAVAILABLE');
  }
}
