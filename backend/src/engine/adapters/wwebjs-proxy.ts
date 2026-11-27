import { normalizeLegacyNetwork, proxyServer, NetworkConfigurationError } from '../network/effective-network-config';

/**
 * Whether a per-session proxy URL parses to a supported scheme — defense-in-depth for a stored proxy
 * that bypassed DTO validation (e.g. loaded from the DB on restart). The host is NOT SSRF-blocked: a
 * per-session proxy is operator-chosen egress, and a loopback proxy sidecar is a legitimate setup.
 */
export function isSupportedProxyUrl(url: string): boolean {
  try {
    return normalizeLegacyNetwork({ proxyUrl: url }).mode === 'proxy';
  } catch {
    return false;
  }
}

export interface ProxyLaunchConfig {
  /** Credential-less `--proxy-server` value — Chromium ignores credentials embedded in this flag. */
  serverArg: string;
  /** Username/password for whatsapp-web.js's `proxyAuthentication` (→ `page.authenticate`, HTTP/HTTPS only). */
  proxyAuthentication?: { username: string; password: string };
  /** The URL carries credentials for a SOCKS proxy, which Chromium cannot authenticate at all. */
  socksAuthUnsupported: boolean;
}

/**
 * Split a proxy URL into a credential-less `--proxy-server` value plus, for an HTTP/HTTPS proxy, the
 * username/password to hand to whatsapp-web.js's `proxyAuthentication` (which calls `page.authenticate`
 * — the only way Chromium authenticates a proxy). Credentials embedded in `--proxy-server` are ignored
 * by Chromium, and SOCKS proxies cannot be authenticated at all, so SOCKS credentials are surfaced via
 * `socksAuthUnsupported` for the caller to warn about instead of failing with an opaque nav timeout (#628).
 * Call only with a URL that already passed {@link isSupportedProxyUrl}.
 */
export function buildProxyLaunchConfig(url: string): ProxyLaunchConfig {
  const network = normalizeLegacyNetwork({ proxyUrl: url });
  if (network.mode !== 'proxy') throw new NetworkConfigurationError('PROXY_CONFIGURATION_INVALID');
  const serverArg = proxyServer(network);
  const isSocks = network.protocol === 'socks4' || network.protocol === 'socks5';
  if (network.authentication && !isSocks) {
    return { serverArg, proxyAuthentication: network.authentication, socksAuthUnsupported: false };
  }
  return { serverArg, socksAuthUnsupported: !!network.authentication && isSocks };
}
