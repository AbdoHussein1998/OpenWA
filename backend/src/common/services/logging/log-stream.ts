import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { isOpenLogFile, isSealedLogFile, isQuarantinedLogFile } from './log-segment.manager';
import { streamSettings } from './logging-settings';
import type { AppLogLevel } from './log-entry.interface';

type Notice = { name: string; offset: number; records: number; bytes: number; since: number };
type Frame = { v: 1; id: number; name: string; offset: number };
type Timer = ReturnType<typeof setTimeout>;

// One outstanding request, with at most one additional high-water mark per segment.
// A lost connection hands outstanding work back to checkpoint recovery.
export class LogStream {
  readonly settings = streamSettings();
  private server?: WebSocketServer;
  private client?: WebSocket;
  private pending = new Map<string, Notice>();
  private flight?: Notice & { id: number };
  private timer?: Timer;
  private retry?: Timer;
  private deadline?: Timer;
  private seq = 0;
  private failures = 0;
  private reconnects = 0;
  private stopped = false;
  private lastAckAt: string | null = null;
  private latencyMs: number | null = null;
  private readonly token = randomUUID();

  constructor(
    private ingest: (name: string, offset: number) => Promise<number>,
    private recover: () => void,
  ) {}

  get connected() {
    return this.client?.readyState === WebSocket.OPEN;
  }
  status() {
    const batch = [...this.pending.values()];
    if (this.flight) batch.push(this.flight);
    return {
      mode: !this.settings.enabled ? 'polling' : this.connected ? 'websocket' : 'reconnecting',
      connected: this.connected,
      reconnects: this.reconnects,
      lastAckAt: this.lastAckAt,
      latencyMs: this.latencyMs,
      pendingRecords: batch.reduce((n, x) => n + x.records, 0),
      pendingBytes: batch.reduce((n, x) => n + x.bytes, 0),
      inFlight: this.flight?.records ?? 0,
    };
  }

  start() {
    if (!this.settings.enabled || this.stopped) return;
    const server = (this.server = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      maxPayload: 1024,
      verifyClient: ({ req }: { req: import('node:http').IncomingMessage }) =>
        req.headers.authorization === 'Bearer ' + this.token,
    }));
    server.on('error', () => this.disconnect(server));
    server.on('connection', peer => {
      peer.on('error', () => peer.terminate());
      peer.on('message', raw => {
        void this.receive(peer, raw.toString()).catch(() => peer.terminate());
      });
    });
    server.once('listening', () => {
      if (this.server !== server) return;
      const address = server.address();
      if (!address || typeof address === 'string') return this.disconnect(server);
      const client = (this.client = new WebSocket('ws://127.0.0.1:' + address.port, {
        headers: { Authorization: 'Bearer ' + this.token },
        handshakeTimeout: this.settings.timeout,
        maxPayload: 1024,
      }));
      client.on('error', () => client.terminate());
      client.once('close', () => this.disconnect(server));
      client.on('open', () => {
        this.recover();
        this.send();
      });
      client.on('message', raw => {
        if (client !== this.client) return;
        try {
          const ack = JSON.parse(raw.toString());
          const f = this.flight;
          if (!f || ack.id !== f.id || !Number.isSafeInteger(ack.offset) || ack.offset < f.offset) throw Error();
          clearTimeout(this.deadline);
          this.flight = undefined;
          this.failures = 0;
          this.lastAckAt = new Date().toISOString();
          this.latencyMs = Date.now() - f.since;
          this.send();
        } catch {
          client.terminate();
        }
      });
    });
  }

  private async receive(peer: WebSocket, text: string) {
    const frame: Frame = JSON.parse(text);
    const f = this.flight;
    if (
      !f ||
      frame.v !== 1 ||
      frame.id !== f.id ||
      frame.offset !== f.offset ||
      frame.name !== f.name ||
      !Number.isSafeInteger(frame.offset) ||
      frame.offset < 0 ||
      !(isOpenLogFile(frame.name) || isSealedLogFile(frame.name) || isQuarantinedLogFile(frame.name))
    )
      throw Error();
    const offset = await this.ingest(frame.name, frame.offset);
    if (peer.readyState === WebSocket.OPEN) peer.send(JSON.stringify({ id: frame.id, offset }));
  }

  append = (name: string, offset: number, bytes: number, level: AppLogLevel) => {
    if (!this.connected) return; // on open, recover everything written while offline
    if (this.pending.size >= 256) {
      this.client?.terminate();
      return;
    }
    const item = this.pending.get(name) ?? { name, offset, records: 0, bytes: 0, since: Date.now() };
    item.offset = Math.max(item.offset, offset);
    item.records += Number(bytes > 0);
    item.bytes += bytes;
    this.pending.set(name, item);
    if (
      !bytes ||
      level === 'fatal' ||
      level === 'error' ||
      level === 'warn' ||
      item.records >= this.settings.count ||
      item.bytes >= this.settings.bytes
    )
      this.send();
    else if (!this.timer) {
      this.timer = setTimeout(() => this.send(), this.settings.interval);
    }
  };

  private send() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const item = this.pending.values().next().value;
    if (!item || this.flight || !this.connected) return;
    this.pending.delete(item.name);
    const id = ++this.seq;
    this.flight = { ...item, id };
    const socket = this.client!;
    this.deadline = setTimeout(() => socket.terminate(), this.settings.timeout);
    socket.send(JSON.stringify({ v: 1, id, name: item.name, offset: item.offset }));
  }

  private disconnect(server: WebSocketServer) {
    if (server !== this.server) return;
    this.dispose();
    if (this.stopped) return;
    this.reconnects++;
    this.recover();
    const delay = Math.min(this.settings.max, this.settings.min * 2 ** this.failures++);
    this.retry = setTimeout(() => this.start(), delay);
    this.retry.unref();
  }

  private dispose() {
    clearTimeout(this.timer);
    clearTimeout(this.deadline);
    clearTimeout(this.retry);
    this.timer = undefined;
    const server = this.server;
    this.server = undefined;
    this.client?.terminate();
    this.client = undefined;
    server?.clients.forEach(peer => peer.terminate());
    server?.close();
    this.pending.clear();
    this.flight = undefined;
  }
  close() {
    this.stopped = true;
    this.dispose();
  }
}
