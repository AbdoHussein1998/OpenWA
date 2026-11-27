import { Dispatcher1Wrapper, ProxyAgent, Socks5ProxyAgent, type Dispatcher } from 'undici';
import { NetworkConfigurationError, proxyServer, type ProxyNetworkConfig } from './effective-network-config';

/** rc14 uses Node HTTPS agents for WebSocket and upload, and Fetch dispatchers
 * for app-state, history, and certain profile-image reads. Keep both scoped to
 * the same connection. Never let a proxied socket inherit the global dispatcher. */
export function createBaileysFetchDispatcher(route: ProxyNetworkConfig): Dispatcher {
  if (route.protocol === 'socks4') throw new NetworkConfigurationError('PROXY_PROTOCOL_UNSUPPORTED');
  const endpoint = proxyServer(route);
  const auth = route.authentication;
  try {
    if (route.protocol === 'socks5') {
      return new Dispatcher1Wrapper(new Socks5ProxyAgent(endpoint,
        auth && { username: auth.username, password: auth.password }));
    }
    // The Node 22/24 built-in Fetch uses legacy dispatcher callbacks. The
    // installed Undici 8 uses the newer callback protocol.
    return new Dispatcher1Wrapper(new ProxyAgent({
      uri: endpoint,
      proxyTunnel: true,
      proxyTls: { rejectUnauthorized: true },
      requestTls: { rejectUnauthorized: true },
      ...(auth && { token: `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}` }),
    }));
  } catch {
    throw new NetworkConfigurationError('PROXY_AGENT_CREATION_FAILED');
  }
}
