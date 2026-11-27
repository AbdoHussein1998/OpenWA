import type { Socket } from 'node:net';
import { createRequire } from 'node:module';
import { assertLocalBrowserCdpEndpoint } from '../browser-cdp-endpoint-policy';

/** Structural Puppeteer ConnectionTransport. No URL is passed to Puppeteer. */
export interface NativePrivateCdpTransport {
  send(message: string): void;
  close(): void;
  onmessage?: (message: string) => void;
  onclose?: () => void;
}

const MAX_MESSAGE = 16 * 1024 * 1024;
const MAX_PENDING = 32 * 1024 * 1024;
const MAX_EARLY_MESSAGES = 256;

// Use the WebSocket implementation installed with the locked Puppeteer core,
// not a second framing implementation or Node's global WebSocket (which cannot
// directly consume an inherited connected stream). No dynamic URL dialing.
interface PrivateWebSocket {
  readyState: number;
  bufferedAmount: number;
  on(event: string, callback: (...args: any[]) => void): this;
  send(message: string, callback: (error?: Error) => void): void;
  terminate(): void;
}
type WebSocketConstructor = new (url: string, options: Record<string, unknown>) => PrivateWebSocket;
function installedWebSocket(): WebSocketConstructor {
  try {
    const fromPuppeteer = createRequire(require.resolve('puppeteer-core'));
    return fromPuppeteer('ws') as WebSocketConstructor;
  } catch { throw new Error('V3_PRIVATE_CDP_WEBSOCKET_DEPENDENCY_UNAVAILABLE'); }
}

/** Consumes one already connected, trusted supervisor stream. The supplied
 * endpoint is only used for the WebSocket HTTP upgrade request, never as a
 * destination to dial. The caller MUST attest the socket's attempt ownership
 * before calling. Closing this transport is NOT native process-stop proof.
 * No production V3 launch path is enabled by this module. */
export async function openNativePrivateCdpTransport(socket: Socket, endpoint: string,
  handshakeTimeoutMs = 5_000): Promise<NativePrivateCdpTransport> {
  let ws: PrivateWebSocket | undefined;
  try {
    if (process.platform !== 'linux' || !socket || socket.destroyed || socket.connecting || socket.pending ||
        !socket.readable || !socket.writable || socket.remoteAddress !== undefined || socket.remotePort !== undefined)
      throw new Error('V3_PRIVATE_CDP_CONNECTED_STREAM_REQUIRED');
    assertLocalBrowserCdpEndpoint(endpoint);
    if (new URL(endpoint).protocol !== 'ws:' || !Number.isSafeInteger(handshakeTimeoutMs) ||
        handshakeTimeoutMs < 1 || handshakeTimeoutMs > 60_000)
      throw new Error('V3_PRIVATE_CDP_OPTIONS_INVALID');
    const WebSocket = installedWebSocket();
    let consumed = false;
    let upgraded = false;
    let closed = false;
    let notifyClosed = false;
    let onMessage: NativePrivateCdpTransport['onmessage'];
    let onClose: NativePrivateCdpTransport['onclose'];
    let early: string[] = [];
    let earlyBytes = 0;
    let pendingBytes = 0;
    const destroy = () => {
      if (closed) return;
      closed = true;
      early = []; earlyBytes = 0;
      try { ws?.terminate(); } finally { socket.destroy(); }
      if (onClose && !notifyClosed) { notifyClosed = true; onClose(); }
    };
    const transport: NativePrivateCdpTransport = {
      send(message) {
        if (closed || ws?.readyState !== 1) throw new Error('V3_PRIVATE_CDP_CLOSED');
        if (typeof message !== 'string' || Buffer.byteLength(message) > MAX_MESSAGE ||
            pendingBytes + Buffer.byteLength(message) > MAX_PENDING || ws.bufferedAmount > MAX_PENDING) {
          destroy(); throw new Error('V3_PRIVATE_CDP_BACKPRESSURE');
        }
        const bytes = Buffer.byteLength(message);
        pendingBytes += bytes;
        try { ws.send(message, error => { pendingBytes -= bytes; if (error) destroy(); }); }
        catch { pendingBytes -= bytes; destroy(); throw new Error('V3_PRIVATE_CDP_SEND_FAILED'); }
      },
      close: destroy,
      get onmessage() { return onMessage; },
      set onmessage(callback) {
        onMessage = callback;
        if (!callback || closed) return;
        const messages = early; early = []; earlyBytes = 0;
        for (const message of messages) { if (closed) break; callback(message); }
      },
      get onclose() { return onClose; },
      set onclose(callback) {
        onClose = callback;
        if (closed && callback && !notifyClosed) { notifyClosed = true; callback(); }
      },
    };
    // No agent/proxy, redirect, compression or DNS fallback. Node HTTP calls
    // createConnection only when no agent is supplied. Verify the actual
    // upgraded socket as well, so an unexpected library change fails closed.
    ws = new WebSocket(endpoint, {
      createConnection: () => {
        if (consumed || socket.destroyed) throw new Error('V3_PRIVATE_CDP_STREAM_REUSED');
        consumed = true; return socket;
      },
      followRedirects: false, perMessageDeflate: false, maxPayload: MAX_MESSAGE,
      handshakeTimeout: handshakeTimeoutMs,
    });
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        if (error) { reject(error); destroy(); } else resolve();
      };
      const fail = () => finish(new Error('V3_PRIVATE_CDP_HANDSHAKE_FAILED'));
      const timer = setTimeout(fail, handshakeTimeoutMs);
      ws!.on('upgrade', response => {
        upgraded = consumed && response.socket === socket;
        if (!upgraded) fail();
      });
      ws!.on('open', () => upgraded && !closed ? finish() : fail());
      ws!.on('error', () => { fail(); destroy(); });
      ws!.on('close', () => { fail(); destroy(); });
      ws!.on('message', (data: Buffer, binary: boolean) => {
        if (closed) return;
        if (binary || !Buffer.isBuffer(data) || data.length > MAX_MESSAGE) { destroy(); return; }
        const message = data.toString('utf8');
        if (onMessage) onMessage(message);
        else if (early.length >= MAX_EARLY_MESSAGES || earlyBytes + data.length > MAX_PENDING) destroy();
        else { early.push(message); earlyBytes += data.length; }
      });
    });
    if (closed) throw new Error('V3_PRIVATE_CDP_CLOSED');
    return transport;
  } catch (error) {
    try { ws?.terminate(); } finally { socket?.destroy(); }
    throw error;
  }
}
