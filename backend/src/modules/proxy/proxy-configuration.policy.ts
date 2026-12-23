import { isIP, BlockList } from 'node:net';
import { NETWORK_PROXY_PROTOCOLS, NetworkProxyProtocol, ProxyAuthentication, ProxyNetworkConfig } from '../../engine/network/effective-network-config';

export class ProxyPolicyError extends Error {
  constructor(readonly code: 'CONFIG' | 'DNS' | 'PROXY_SECRET_UNAVAILABLE') { super(code); }
}
export function normalizeProxyHost(value: string): string {
  if (typeof value !== 'string' || !value || value.length > 253 || /[%\s]/.test(value)) throw new ProxyPolicyError('CONFIG');
  const raw = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
  if (isIP(raw) === 6) return new URL(`http://[${raw}]/`).hostname;
  if (isIP(raw) === 4) return raw;
  const host = raw.toLowerCase().replace(/\.$/, '');
  if (!host || !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw new ProxyPolicyError('CONFIG');
  // Reject ambiguous numeric/hex/octal IP spellings rather than let URL parsing reinterpret them.
  try { if (new URL(`http://${host}/`).hostname !== host) throw new Error(); } catch { throw new ProxyPolicyError('CONFIG'); }
  return host;
}
export const bareHost = (host: string): string => host.replace(/^\[|\]$/g, '');
export function validateAuthentication(scheme: NetworkProxyProtocol, auth?: ProxyAuthentication): void {
  if (!auth) return;
  if (scheme === 'socks4' || typeof auth.username !== 'string' || typeof auth.password !== 'string' || !auth.username || !auth.password ||
      auth.username.length > 255 || auth.password.length > 1024 || /[\x00-\x1f\x7f]/.test(auth.username + auth.password) ||
      ((scheme === 'http' || scheme === 'https') && auth.username.includes(':')) ||
      (scheme === 'socks5' && (Buffer.byteLength(auth.username) > 255 || Buffer.byteLength(auth.password) > 255))) throw new ProxyPolicyError('CONFIG');
}
export function configuredNetwork(scheme: NetworkProxyProtocol, host: string, port: number, authentication?: ProxyAuthentication): ProxyNetworkConfig {
  if (!NETWORK_PROXY_PROTOCOLS.includes(scheme) || !Number.isInteger(port) || port < 1 || port > 65535) throw new ProxyPolicyError('CONFIG');
  validateAuthentication(scheme, authentication);
  const network: ProxyNetworkConfig = { mode: 'proxy', protocol: scheme, host: normalizeProxyHost(host), port,
    ...(authentication ? { authentication: Object.freeze({ ...authentication }) } : {}) };
  Object.defineProperty(network, 'toJSON', { value: () => ({ mode: 'proxy', protocol: scheme, authenticationConfigured: !!authentication }) });
  return Object.freeze(network);
}
// Conservative dedicated probe policy: only ordinary global unicast IPv6, no transition ranges.
const denied = new BlockList();
for (const [ip, prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['168.63.129.16',32],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3]] as const) denied.addSubnet(ip,prefix,'ipv4');
for (const [ip,prefix] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]] as const) denied.addSubnet(ip,prefix,'ipv6');
const global6 = new BlockList(); global6.addSubnet('2000::',3,'ipv6');
export function publicAddress(ip: string): boolean {
  if (isIP(ip) === 4) return !denied.check(ip,'ipv4');
  if (isIP(ip) === 6 && !ip.includes('%')) return global6.check(ip,'ipv6') && !denied.check(ip,'ipv6');
  return false;
}
// Even explicitly allowed internal addresses cannot target metadata/link-local/unspecified.
const never = new BlockList();
for (const [ip,prefix] of [['0.0.0.0',8],['169.254.0.0',16],['224.0.0.0',3],['100.100.100.200',32],['168.63.129.16',32]] as const) never.addSubnet(ip,prefix,'ipv4');
for (const [ip,prefix] of [['::',128],['fe80::',10],['ff00::',8],['fd00:ec2::254',128]] as const) never.addSubnet(ip,prefix,'ipv6');
const private4 = new BlockList();
for (const [ip,prefix] of [['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['172.16.0.0',12],['192.168.0.0',16]] as const) private4.addSubnet(ip,prefix,'ipv4');
const private6 = new BlockList(); private6.addSubnet('fc00::',7,'ipv6'); private6.addAddress('::1','ipv6');
export function allowedProxyAddress(ip: string, internal: ReadonlySet<string>): boolean {
  if (!isIP(ip) || ip.includes('%')) return false;
  if (never.check(ip, isIP(ip) === 4 ? 'ipv4' : 'ipv6')) return false;
  if (publicAddress(ip)) return true;
  return (isIP(ip) === 4 ? private4.check(ip,'ipv4') : private6.check(ip,'ipv6')) && internal.has(normalizeProxyHost(ip));
}
export function readInternalAddresses(raw: unknown): ReadonlySet<string> {
  if (raw === undefined || raw === '') return new Set();
  if (typeof raw !== 'string') throw new ProxyPolicyError('CONFIG');
  return new Set(raw.split(',').map(value => {
    const ip = normalizeProxyHost(value.trim());
    if (!isIP(bareHost(ip)) || !allowedProxyAddress(bareHost(ip), new Set([ip]))) throw new ProxyPolicyError('CONFIG');
    return ip;
  }));
}
export function readEgressUrl(raw: unknown): URL {
  try {
    if (typeof raw !== 'string' || raw.length > 2048 || /[\x00-\x20\x7f]/.test(raw)) throw new Error();
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.port || isIP(bareHost(url.hostname))) throw new Error();
    if (normalizeProxyHost(url.hostname) !== url.hostname) throw new Error();
    return url;
  } catch { throw new ProxyPolicyError('CONFIG'); }
}

export function readProbeTimeoutMs(raw?: unknown): number {
  if (raw === undefined || raw === '') return 30_000;
  if (typeof raw !== 'string' || !/^[1-9][0-9]{3,4}$/.test(raw) || Number(raw) > 60_000) {
    throw new ProxyPolicyError('CONFIG');
  }
  return Number(raw);
}

/** Explicit local single-node opt-in for unverified Chromium/Baileys proxy routing. */
export function allowUnverifiedLocalProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PROXY_ALLOW_UNVERIFIED_LOCAL === 'true' &&
    env.PROXY_REGISTRY_ENABLED === 'true' &&
    env.PROXY_OFFLINE_ASSIGNMENT_ENABLED === 'true' &&
    env.PROXY_RUNTIME_ATTEMPTS_ENABLED === 'true' &&
    !env.NODE_URL &&
    env.BROWSER_PACKAGE_CLUSTER_MODE !== 'true';
}

/** Explicit deployment port policy for probes; saving metadata does not open sockets. */
export function readProbePorts(raw: unknown): ReadonlySet<number> | 'public' {
  // Opt-in for arbitrary public proxy ports. Never extend this to private targets.
  if (raw === 'public') return 'public';
  if (raw === undefined) return new Set([80,443,1080,3128,8080,8443]);
  if (typeof raw !== 'string' || raw.length > 1024 || !raw) throw new ProxyPolicyError('CONFIG');
  return new Set(raw.split(',').map(value => {
    if (!/^\d{1,5}$/.test(value.trim())) throw new ProxyPolicyError('CONFIG');
    const port = Number(value); if (port < 1 || port > 65535) throw new ProxyPolicyError('CONFIG'); return port;
  }));
}
