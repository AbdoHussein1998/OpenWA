import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

/** Explicitly NOT an egress guarantee; see BROWSER_PROXY_EGRESS_NOT_CERTIFIED. */
export class BrowserPrivateProxyChannelError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'BrowserPrivateProxyChannelError'; }
}
const fail = (code: string): never => { throw new BrowserPrivateProxyChannelError(code); };

export interface PrivateProxyRequest {
  readonly url: string;
  readonly type: 'http' | 'https' | 'socks5';
}

/**
 * Only a private inherited FD3 (host -> adapter) may contain credentials.
 * Browser adapters MUST NOT copy them to argv, environment, logs or CDP JSON.
 * FD4 (adapter -> host) carries the challenge-response acknowledgement.
 * The backend cannot infer egress compliance from an acknowledgement alone.
 */
export function proxyChannelStdio(): readonly ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] {
  return ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'];
}

export function validatePrivateProxy(input: PrivateProxyRequest): {
  readonly protocol: 'http:' | 'https:' | 'socks5:';
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly password: string;
  readonly dns: 'proxy-only';
} {
  if (!input || !['http', 'https', 'socks5'].includes(input.type) ||
      typeof input.url !== 'string' || input.url.length > 2048 || /[\x00-\x1f]/.test(input.url))
    fail('PROXY_CONFIGURATION_INVALID');
  let parsed: URL;
  try { parsed = new URL(input.url); }
  catch { return fail('PROXY_CONFIGURATION_INVALID'); }
  if (parsed.protocol !== input.type + ':' || parsed.hash || parsed.search || (parsed.pathname !== '/' && parsed.pathname !== '') ||
      !parsed.hostname || parsed.hostname.length > 253 || !parsed.port)
    fail('PROXY_CONFIGURATION_INVALID');
  const port = Number(parsed.port);
  if (!Number.isSafeInteger(port) || port <= 0 || port > 65535)
    fail('PROXY_CONFIGURATION_INVALID');
  let username: string; let password: string;
  try { username = decodeURIComponent(parsed.username); password = decodeURIComponent(parsed.password); }
  catch { return fail('PROXY_CONFIGURATION_INVALID'); }
  if (username.length > 256 || password.length > 256 || /[\x00-\x1f]/.test(username + password))
    fail('PROXY_CONFIGURATION_INVALID');
  return Object.freeze({ protocol: parsed.protocol as 'http:' | 'https:' | 'socks5:',
    host: parsed.hostname, port, username, password, dns: 'proxy-only' as const });
}

/**
 * A protocol prototype for signed, host-started adapters. This function does
 * not enable proxied sessions: the host still requires independent browser
 * traffic and DNS leak certification and a mandatory network egress boundary.
 */
export async function sendPrivateProxyConfiguration(child: Pick<ChildProcess, 'stdio'>,
  configuration: PrivateProxyRequest, timeoutMs = 3_000): Promise<void> {
  const request = validatePrivateProxy(configuration);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 10_000)
    fail('PROXY_CHANNEL_TIMEOUT_INVALID');
  const outgoing = child.stdio[3] as Writable | undefined;
  const incoming = child.stdio[4] as Readable | undefined;
  if (!outgoing || !incoming) fail('PROXY_CHANNEL_UNAVAILABLE');
  const writePipe = outgoing as Writable;
  const readPipe = incoming as Readable;
  // Keep lifecycle errors from becoming uncaught after the handshake has
  // resolved and the child closes its inherited descriptors.
  readPipe.on('error', () => undefined);
  writePipe.on('error', () => undefined);
  const challenge = randomBytes(32);
  const secret = randomBytes(32);
  const challengeHex = challenge.toString('hex');
  const message = JSON.stringify({ version: 1, request, challenge: challengeHex,
    acknowledgementKey: secret.toString('hex') }) + '\n';
  if (Buffer.byteLength(message) > 4096) fail('PROXY_CHANNEL_MESSAGE_TOO_LARGE');
  const expected = createHmac('sha256', secret).update('openwa-proxy-config-v1:' + challengeHex).digest();
  try {
    const ack = await new Promise<Buffer>((resolve, reject) => {
      let data = Buffer.alloc(0);
      const timer = setTimeout(() => reject(new BrowserPrivateProxyChannelError('PROXY_CHANNEL_ACK_TIMEOUT')), timeoutMs);
      const cleanup = () => {
        clearTimeout(timer); readPipe.off('data', onData); readPipe.off('error', onError);
        readPipe.off('end', onEnd); writePipe.off('error', onError);
      };
      const finish = (error?: Error, value?: Buffer) => {
        cleanup(); if (error) reject(error); else resolve(value!);
      };
      const onError = () => finish(new BrowserPrivateProxyChannelError('PROXY_CHANNEL_IO_FAILED'));
      const onEnd = () => finish(new BrowserPrivateProxyChannelError('PROXY_CHANNEL_DISCONNECTED'));
      const onData = (chunk: Buffer) => {
        if (data.length + chunk.length > 128) return finish(new BrowserPrivateProxyChannelError('PROXY_CHANNEL_BAD_ACK'));
        data = Buffer.concat([data, chunk]);
        const end = data.indexOf(10);
        if (end >= 0) finish(undefined, data.subarray(0, end));
      };
      readPipe.on('data', onData); readPipe.once('error', onError); readPipe.once('end', onEnd);
      writePipe.once('error', onError);
      writePipe.end(message, 'utf8');
    });
    if (!/^[0-9a-f]{64}$/.test(ack.toString('utf8')) ||
        !timingSafeEqual(Buffer.from(ack.toString('utf8'), 'hex'), expected))
      fail('PROXY_CHANNEL_BAD_ACK');
  } finally {
    challenge.fill(0);
    secret.fill(0);
  }
}
