import { assertLocalBrowserCdpEndpoint } from '../browser-cdp-endpoint-policy';
import type { NativePrivateCdpTransport } from './browser-native-private-cdp-transport';

/** A protected stream must be supplied by the trusted owner, never an HTTP DTO. */
export type BrowserProbeConnection = string | NativePrivateCdpTransport;
const claimedTransports = new WeakSet<NativePrivateCdpTransport>();

const LIMIT_BYTES = 64 * 1024;
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Probe-only, sequential CDP transport. A loopback URL is NOT a protected
 * connection identity. Callers must separately attest the owned listener or
 * private stream. The native WebSocket API allocates a message before delivering it here;
 * the size bound limits parsing, not underlying network-buffer allocation. */
export class BrowserProbeCdpClient {
  private readonly socket?: WebSocket;
  private readonly transport?: NativePrivateCdpTransport;
  private closed = false;
  private serial = 0;
  private failed = false;
  private pending?: { id: number; sessionId?: string; timer: ReturnType<typeof setTimeout>;
    resolve: (result: Record<string, unknown>) => void; reject: (error: Error) => void };
  private connecting?: { timer: ReturnType<typeof setTimeout>; resolve: () => void; reject: (error: Error) => void };
  private readonly deadline: number;

  constructor(connection: BrowserProbeConnection, timeoutMs: number,
    openSocket: (url: string) => WebSocket = url => new WebSocket(url)) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 120_000) throw new Error('CDP_PROBE_TIMEOUT_INVALID');
    this.deadline = performance.now() + timeoutMs;
    if (typeof connection !== 'string') {
      // The transport has already completed its private handshake. The caller
      // owns native scope attestation; this class does not infer it from shape.
      if (!connection || typeof connection.send !== 'function' || typeof connection.close !== 'function' ||
          claimedTransports.has(connection) || connection.onmessage || connection.onclose)
        throw new Error('CDP_PROBE_TRANSPORT_IN_USE_OR_INVALID');
      claimedTransports.add(connection);
      this.transport = connection;
      try {
        connection.onclose = () => this.fail('CDP_PROBE_DISCONNECTED');
        if (!this.failed) connection.onmessage = message => this.receive(message);
      } catch (error) { this.close(); throw error; }
      return;
    }
    assertLocalBrowserCdpEndpoint(connection);
    this.socket = openSocket(connection);
    this.socket.addEventListener('open', () => {
      // Some implementations cannot close during CONNECTING. A late open
      // must still be closed after a timeout or cancellation.
      if (this.failed) { try { this.socket!.close(); } catch { /* already closed */ } return; }
      const entry = this.connecting;
      if (entry) { clearTimeout(entry.timer); this.connecting = undefined; entry.resolve(); }
    });
    this.socket.addEventListener('close', () => this.fail('CDP_PROBE_DISCONNECTED'));
    this.socket.addEventListener('error', () => this.fail('CDP_PROBE_DISCONNECTED'));
    this.socket.addEventListener('message', event => this.receive(event.data));
  }

  private receive(data: unknown): void {
    if (this.failed) return;
    if (typeof data !== 'string' || Buffer.byteLength(data) > LIMIT_BYTES) return this.fail('CDP_PROBE_MESSAGE_INVALID');
    let decoded: unknown;
    try { decoded = JSON.parse(data); } catch { return this.fail('CDP_PROBE_MESSAGE_INVALID'); }
    if (!object(decoded)) return this.fail('CDP_PROBE_MESSAGE_INVALID');
    // CDP notifications have no id. Never treat them as command replies.
    if (decoded.id === undefined && typeof decoded.method === 'string') return;
    const entry = this.pending;
    if (!entry || decoded.id !== entry.id || decoded.sessionId !== entry.sessionId)
      return this.fail('CDP_PROBE_REPLY_MISMATCH');
    if (decoded.error !== undefined || !object(decoded.result)) return this.fail('CDP_PROBE_COMMAND_FAILED');
    clearTimeout(entry.timer); this.pending = undefined; entry.resolve(decoded.result);
  }

  private fail(code: string): void {
    this.failed = true;
    const error = new Error(code);
    const command = this.pending; this.pending = undefined;
    if (command) { clearTimeout(command.timer); command.reject(error); }
    const connection = this.connecting; this.connecting = undefined;
    if (connection) { clearTimeout(connection.timer); connection.reject(error); }
    this.close();
  }

  private remaining(limit: number): number { return Math.max(0, Math.min(limit, this.deadline - performance.now())); }

  connect(): Promise<void> {
    if (this.failed || this.remaining(5_000) <= 0) return Promise.reject(new Error('CDP_PROBE_DISCONNECTED'));
    if (this.transport || this.socket?.readyState === 1) return Promise.resolve();
    if (this.socket?.readyState !== 0 || this.connecting) return Promise.reject(new Error('CDP_PROBE_CONNECTION_STATE_INVALID'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail('CDP_PROBE_CONNECT_TIMEOUT'), this.remaining(5_000));
      this.connecting = { timer, resolve, reject };
    });
  }

  execute(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    if (this.failed || (!this.transport && this.socket?.readyState !== 1)) return Promise.reject(new Error('CDP_PROBE_DISCONNECTED'));
    if (this.pending) return Promise.reject(new Error('CDP_PROBE_CONCURRENT_COMMAND'));
    if (this.remaining(4_000) <= 0) { this.fail('CDP_PROBE_COMMAND_TIMEOUT'); return Promise.reject(new Error('CDP_PROBE_COMMAND_TIMEOUT')); }
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail('CDP_PROBE_COMMAND_TIMEOUT'), this.remaining(4_000));
      this.pending = { id, sessionId, timer, resolve, reject };
      try { (this.transport ?? this.socket!).send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }
      catch { this.fail('CDP_PROBE_SEND_FAILED'); }
    });
  }

  close(): void {
    if (!this.failed) { this.fail('CDP_PROBE_DISCONNECTED'); return; }
    // Also cancel an in-progress handshake. Some WebSocket implementations
    // throw on CONNECTING; the open handler above closes any late connection.
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.transport) this.transport.close();
      else if (this.socket && this.socket.readyState < 2) this.socket.close();
    } catch { /* already failing */ }
  }
}
