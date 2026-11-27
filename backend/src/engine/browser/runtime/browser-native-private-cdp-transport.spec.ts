import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as net from 'node:net';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { openNativePrivateCdpTransport } from './browser-native-private-cdp-transport';

const endpoint = 'ws://127.0.0.1:9222/devtools/browser/fixture';
const linuxDescribe = process.platform === 'linux' ? describe : describe.skip;
linuxDescribe('native private CDP transport', () => {
  it('rejects an unconnected stream without resolving any dependency', async () => {
    const socket = new net.Socket();
    await assert.rejects(openNativePrivateCdpTransport(socket, endpoint), /CONNECTED_STREAM_REQUIRED/);
    assert.equal(socket.destroyed, true);
  });
  it('refuses a real TCP stream even if it is loopback', async () => {
    const server = net.createServer(s => s.end());
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const socket = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1');
    try {
      await once(socket, 'connect');
      await assert.rejects(openNativePrivateCdpTransport(socket, endpoint), /CONNECTED_STREAM_REQUIRED/);
      assert.equal(socket.destroyed, true);
    } finally { socket.destroy(); await new Promise<void>(r => server.close(() => r())); }
  });
  it('uses the installed WebSocket implementation over a private stream without TCP dialing', async () => {
    const fromPuppeteer = createRequire(require.resolve('puppeteer-core'));
    const { WebSocketServer } = fromPuppeteer('ws');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-cdp-'));
    const socketPath = path.join(root, 'test.sock');
    const wss = new WebSocketServer({ noServer: true });
    const http = require('node:http').createServer();
    http.on('upgrade', (req: any, socket: any, head: Buffer) => wss.handleUpgrade(req, socket, head, (peer: any) => {
      peer.on('message', (data: Buffer) => peer.send(data.toString('utf8')));
    }));
    http.listen(socketPath); await once(http, 'listening');
    const socket = net.connect(socketPath);
    try {
      await once(socket, 'connect');
      const transport = await openNativePrivateCdpTransport(socket, endpoint);
      const reply = new Promise<string>(resolve => { transport.onmessage = resolve; });
      transport.send('{"id":1,"method":"Browser.getVersion"}');
      assert.equal(await reply, '{"id":1,"method":"Browser.getVersion"}');
      transport.close(); assert.equal(socket.destroyed, true);
      let closed = 0; transport.onclose = () => { closed++; }; transport.close(); assert.equal(closed, 1);
    } finally {
      socket.destroy(); for (const client of wss.clients) client.terminate(); wss.close();
      await new Promise<void>(r => http.close(() => r())); fs.rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);
});
