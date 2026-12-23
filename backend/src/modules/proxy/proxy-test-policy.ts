import { ConflictException } from '@nestjs/common';
import type { Proxy } from './entities/proxy.entity';

const validityMs = 24 * 60 * 60 * 1000;
function fresh(proxy: Proxy, now: number): boolean {
  const tested = proxy.lastTestAt?.getTime();
  return tested !== undefined &&
    tested <= now && now - tested < validityMs;
}

// Only outcomes reached after the TCP connect event qualify for a saved route.
// Generic CONNECT, TIMEOUT and unknown historical errors do not prove reachability.
const connected = new Set([
  'SUCCEEDED','AUTH','HTTP_ONLY','TUNNEL_TIMEOUT','TUNNEL_REFUSED','RESTRICTED',
  'TLS','PROXY_TLS','DESTINATION_TLS','CERTIFICATE','PROXY_CERTIFICATE',
  'TLS_TIMEOUT','PROXY_TLS_TIMEOUT','EGRESS_TIMEOUT','EGRESS_DENIED','EGRESS',
]);

export function recentProxyConnection(proxy: Proxy, now = Date.now()): boolean {
  return connected.has(proxy.lastTestStatus ?? '') && fresh(proxy,now);
}

export function recentProxyTest(proxy: Proxy, now = Date.now()): boolean {
  return proxy.lastTestStatus === 'SUCCEEDED' && fresh(proxy,now);
}

export function requireRecentProxyTest(proxy: Proxy, mode: 'verified' | 'reachable' = 'verified'): void {
  if (!(mode === 'reachable' ? recentProxyConnection(proxy) : recentProxyTest(proxy))) throw new ConflictException({code:'PROXY_TEST_REQUIRED'});
}
