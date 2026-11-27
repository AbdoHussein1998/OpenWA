import * as http from 'node:http';
import * as net from 'node:net';
import { assertLocalBrowserCdpEndpoint } from '../../browser-cdp-endpoint-policy';
import { BrowserNativeOwnershipError } from '../browser-linux-process-inspector';

function refuse(code: string): never { throw new BrowserNativeOwnershipError(code); }

/** Host-owned port allocation: an intervening listener can only cause a denial,
 * never an attachment, because the OS inspector attests the effective owner. */
export async function allocatePrivateCdpPort(): Promise<number> {
  const server = net.createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    const address = server.address();
    if (!address || typeof address === 'string' || address.address !== '127.0.0.1')
      return refuse('CDP_PORT_ALLOCATION_FAILED');
    return address.port;
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

/** No arbitrary argv/environment from manifests or HTTP requests. */
export function adapterV1Args(input: { port: number; profileDir: string; headless: boolean }): string[] {
  if (!Number.isSafeInteger(input.port) || input.port <= 0 || input.port > 65535 ||
      !input.profileDir || input.profileDir.includes('\0')) refuse('CDP_ADAPTER_ARGUMENTS_INVALID');
  return [
    '--openwa-adapter-version=1',
    '--cdp-bind=127.0.0.1',
    `--cdp-port=${input.port}`,
    `--profile-dir=${input.profileDir}`,
    `--headless=${input.headless}`,
  ];
}

/**
 * Only HTTP on the already-attested loopback listener is permitted. No redirects,
 * arbitrary endpoints, IPv6 fallback, request authorization material or secrets.
 */
export async function discoverAttestedAdapterCdp(port: number): Promise<string> {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) refuse('CDP_PORT_INVALID');
  const data = await new Promise<string>((resolve, reject) => {
    const request = http.get({ hostname: '127.0.0.1', port, path: '/json/version',
      family: 4, timeout: 800, agent: false, headers: { accept: 'application/json' } }, response => {
      if (response.statusCode !== 200) {
        response.resume(); reject(new BrowserNativeOwnershipError('CDP_DISCOVERY_RESPONSE_INVALID')); return;
      }
      const parts: Buffer[] = []; let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 8192) { response.destroy(); reject(new BrowserNativeOwnershipError('CDP_DISCOVERY_RESPONSE_INVALID')); }
        else parts.push(chunk);
      });
      response.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error('CDP_DISCOVERY_TIMEOUT')));
    request.on('error', reject);
  });
  let raw: unknown;
  try { raw = JSON.parse(data); } catch { return refuse('CDP_DISCOVERY_RESPONSE_INVALID'); }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) refuse('CDP_DISCOVERY_RESPONSE_INVALID');
  const result = raw as Record<string, unknown>;
  const endpoint = result.webSocketDebuggerUrl;
  if (typeof endpoint !== 'string') refuse('CDP_DISCOVERY_RESPONSE_INVALID');
  try { assertLocalBrowserCdpEndpoint(endpoint); }
  catch { return refuse('CDP_DISCOVERY_RESPONSE_INVALID'); }
  const url = new URL(endpoint);
  if (url.protocol !== 'ws:' || url.hostname !== '127.0.0.1' || Number(url.port) !== port ||
      !/^\/devtools\/browser\/[a-zA-Z0-9._-]{8,128}$/.test(url.pathname))
    refuse('CDP_DISCOVERY_RESPONSE_INVALID');
  return endpoint;
}
