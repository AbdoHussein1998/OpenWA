/** Internal, transient engine input. Never persist or log the complete object. */
export const NETWORK_PROXY_PROTOCOLS = ['http', 'https', 'socks4', 'socks5'] as const;
export type NetworkProxyProtocol = typeof NETWORK_PROXY_PROTOCOLS[number];
export type NetworkAuthenticationKind = 'none' | 'username-password';
export interface ProxyAuthentication {
  readonly username: string;
  readonly password: string;
}
export type ProxyNetworkConfig = {
  readonly mode: 'proxy';
  readonly protocol: NetworkProxyProtocol;
  readonly host: string;
  readonly port: number;
  readonly authentication?: ProxyAuthentication;
};
export type EffectiveNetworkConfig = { readonly mode: 'direct' } | ProxyNetworkConfig;
export const DIRECT_NETWORK: EffectiveNetworkConfig = Object.freeze({ mode: 'direct' });
export type NetworkConfigurationErrorCode = 'PROXY_CONFIGURATION_INVALID' | 'PROXY_PROTOCOL_UNSUPPORTED' |
  'PROXY_AUTHENTICATION_UNSUPPORTED' | 'PROXY_ROUTING_UNSUPPORTED' | 'MANAGED_CDP_PROXY_ROUTING_UNSUPPORTED' | 'PROXY_AGENT_CREATION_FAILED';
export class NetworkConfigurationError extends Error {
  readonly name = 'NetworkConfigurationError';
  constructor(readonly code: NetworkConfigurationErrorCode) {
    super(code === 'PROXY_PROTOCOL_UNSUPPORTED' ? 'Unsupported proxy protocol (PROXY_PROTOCOL_UNSUPPORTED)' : code);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
const DEFAULT_PORT: Record<NetworkProxyProtocol, number> = { http: 80, https: 443, socks4: 1080, socks5: 1080 };

/**
 * Single legacy normalization rule shared by both engines. The URL scheme is
 * authoritative: old factory paths synthesize proxyType='http' even for SOCKS.
 * A missing URL is legacy direct mode; a supplied invalid URL is NEVER direct.
 * Secrets exist only in memory. Do not send this input to plugin metadata.
 */
export function normalizeLegacyNetwork(input: {
  readonly proxyUrl?: string | null;
  readonly proxyType?: NetworkProxyProtocol | null;
}): EffectiveNetworkConfig {
  if (input.proxyUrl === undefined || input.proxyUrl === null) return DIRECT_NETWORK;
  const invalid = () => new NetworkConfigurationError('PROXY_CONFIGURATION_INVALID');
  if (typeof input.proxyUrl !== 'string' || !input.proxyUrl || /[\x00-\x20\x7f]/.test(input.proxyUrl)) throw invalid();
  let url: URL;
  try { url = new URL(input.proxyUrl); } catch { throw invalid(); }
  const protocol = url.protocol.slice(0, -1) as NetworkProxyProtocol;
  if (!NETWORK_PROXY_PROTOCOLS.includes(protocol)) throw new NetworkConfigurationError('PROXY_PROTOCOL_UNSUPPORTED');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(input.proxyUrl) || !url.hostname || url.search || url.hash || (url.pathname !== '' && url.pathname !== '/')) throw invalid();
  const port = url.port ? Number(url.port) : DEFAULT_PORT[protocol];
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid();
  let username: string; let password: string;
  try { username = decodeURIComponent(url.username); password = decodeURIComponent(url.password); }
  catch { throw invalid(); }
  if (/[\x00-\x1f\x7f]/.test(username + password)) throw invalid();
  const auth = username || password ? Object.freeze({ username, password }) : undefined;
  const result: ProxyNetworkConfig = { mode: 'proxy', protocol, host: url.hostname, port,
    ...(auth ? { authentication: auth } : {}) };
  // JSON serialization deliberately emits no endpoint or credentials. Other
  // logging/inspection APIs may bypass toJSON; do not log or persist this object.
  Object.defineProperty(result, 'toJSON', { enumerable: false, value: () => ({
    mode: 'proxy', protocol, authenticationConfigured: !!auth,
  }) });
  return Object.freeze(result);
}

/** Credential-free endpoint, including IPv6 brackets. Default ports remain implicit for HTTP(S). */
export function proxyServer(network: ProxyNetworkConfig): string {
  const port = (network.protocol === 'http' || network.protocol === 'https') &&
    network.port === DEFAULT_PORT[network.protocol] ? '' : `:${network.port}`;
  return `${network.protocol}://${network.host}${port}`;
}

/** Only the socket-agent boundary may reconstruct a credential-bearing URL. */
export function proxyAgentUrl(network: ProxyNetworkConfig): string {
  const endpoint = proxyServer(network);
  if (!network.authentication) return endpoint;
  const { username, password } = network.authentication;
  const credentials = `${encodeURIComponent(username)}:${encodeURIComponent(password)}`;
  return `${network.protocol}://${credentials}@${endpoint.slice(network.protocol.length + 3)}`;
}

/** Current managed runtime admission must stay fail-closed until host egress is certified. */
export function assertDirectOnlyNetwork(network: EffectiveNetworkConfig): void {
  if (network.mode !== 'direct') throw new NetworkConfigurationError('PROXY_ROUTING_UNSUPPORTED');
}

/** Configuration support, not proof of successful authentication or egress. */
export function assertChromiumNetwork(network: EffectiveNetworkConfig): void {
  if (network.mode === 'proxy' && network.authentication &&
      (network.protocol === 'socks4' || network.protocol === 'socks5')) {
    throw new NetworkConfigurationError('PROXY_AUTHENTICATION_UNSUPPORTED');
  }
}

/** Internal normalized input or legacy compatibility input, never both. */
export function resolveEngineNetwork(input: { readonly network?: EffectiveNetworkConfig;
  readonly proxyUrl?: string | null; readonly proxyType?: NetworkProxyProtocol | null }): EffectiveNetworkConfig {
  if (input.network !== undefined) {
    if (input.proxyUrl != null || input.proxyType != null) throw new NetworkConfigurationError('PROXY_CONFIGURATION_INVALID');
    return input.network;
  }
  return normalizeLegacyNetwork(input);
}

/** A standalone media download has no proven per-session proxy dispatcher in this release.
 * Refuse it for all proxied (including legacy) or invalid routes. Direct sessions retain behavior.
 * A Node Agent configured on a WASocket does not authorize independent library HTTP calls. */
export function allowsStandaloneBaileysMediaDownload(input: Parameters<typeof resolveEngineNetwork>[0]): boolean {
  return allowsDirectEngineFetch(input);
}

/** App-side public URL ingestion uses the SSRF-pinned direct fetch path.
 * It cannot share a proxy dispatcher without preserving destination pinning. */
export function allowsDirectEngineFetch(input: Parameters<typeof resolveEngineNetwork>[0]): boolean {
  try { return resolveEngineNetwork(input).mode === 'direct'; }
  catch { return false; }
}

/** A fresh admission check supplied by the session owner, not by a plugin or API caller. */
export type RouteAdmissionCheck = () => Promise<void>;
