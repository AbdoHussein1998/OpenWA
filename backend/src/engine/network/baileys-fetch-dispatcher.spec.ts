import { createServer, type Server } from 'node:http';
import { createConnection, type AddressInfo, type Socket } from 'node:net';
import { createBaileysFetchDispatcher } from './baileys-fetch-dispatcher';

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return (server.address() as AddressInfo).port;
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

describe('Baileys Fetch dispatcher with a loopback proxy and origin', () => {
  it('sends through authenticated CONNECT and fails closed on refusal and an unavailable proxy', async () => {
    let originRequests = 0;
    let proxyConnections = 0;
    const fixtureSockets = new Set<Socket>();
    const origin = createServer((_request, response) => {
      originRequests += 1;
      response.end('fixture-media');
    });
    const originPort = await listen(origin);
    const authority = `127.0.0.1:${originPort}`;
    const proxy = createServer();
    proxy.on('connect', (request, peer, head) => {
      proxyConnections += 1;
      if (request.url !== authority || request.headers['proxy-authorization'] !== 'Basic Zml4dHVyZTp0ZXN0') {
        peer.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const upstream = createConnection({ host: '127.0.0.1', port: originPort }, () => {
        peer.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(peer).pipe(upstream);
      });
      upstream.on('error', () => peer.destroy());
      peer.on('error', () => upstream.destroy());
      peer.once('close', () => upstream.destroy());
      upstream.once('close', () => peer.destroy());
    });
    proxy.on('connection', socket => {
      fixtureSockets.add(socket);
      socket.once('close', () => fixtureSockets.delete(socket));
    });
    try {
      const proxyPort = await listen(proxy);
      const request = async (password: string) => {
        const dispatcher = createBaileysFetchDispatcher({
          mode: 'proxy', protocol: 'http', host: '127.0.0.1', port: proxyPort,
          authentication: { username: 'fixture', password },
        });
        try {
          const options = { dispatcher, signal: AbortSignal.timeout(3_000) };
          return await (await fetch(`http://${authority}/media`, options)).text();
        } finally {
          await dispatcher.destroy();
        }
      };
      await expect(request('test')).resolves.toBe('fixture-media');
      expect(proxyConnections).toBe(1);
      await expect(request('wrong')).rejects.toThrow();
      expect(proxyConnections).toBeGreaterThan(1);
      expect(originRequests).toBe(1);

      for (const socket of fixtureSockets) socket.destroy();
      await close(proxy);
      await expect(request('test')).rejects.toThrow();
      expect(originRequests).toBe(1);
    } finally {
      for (const socket of fixtureSockets) socket.destroy();
      if (proxy.listening) await close(proxy);
      await close(origin);
    }
  });
});
