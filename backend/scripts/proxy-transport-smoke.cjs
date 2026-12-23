// Disposable Linux container only. This checks transport wiring, never issues network evidence.
const assert = require('node:assert/strict');
const os = require('node:os');
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const net = require('node:net');
const { once } = require('node:events');
const { WebSocket, WebSocketServer } = require('ws');
const { createProxyAgent } = require('../dist/engine/adapters/baileys-lifecycle');
const { createBaileysFetchDispatcher } = require('../dist/engine/network/baileys-fetch-dispatcher');
const { BrowserRuntimeCoordinator } = require('../dist/engine/browser/browser-runtime-coordinator');
const {
  ChromiumRuntimeProvider,
} = require('../dist/engine/browser/providers/chromium-direct/chromium-runtime.provider');
const { BraveBrowser } = require('../dist/engine/browser/implementations/brave.browser');
const { ChromiumBrowser } = require('../dist/engine/browser/implementations/chromium.browser');
const puppeteer = require('puppeteer');

const host = '127.0.0.1';
const viaProxy = '127.0.0.2';
const alternate = '127.0.0.3';
const listen = async (server, port = 0) => {
  server.listen(port, host);
  await once(server, 'listening');
  return server.address().port;
};

async function main() {
  assert.equal(process.platform, 'linux');
  assert.ok(
    Object.values(os.networkInterfaces())
      .flat()
      .every(n => n.internal),
    'Run with --network none',
  );
  const observed = [];
  const observe = req => observed.push([req.socket.remoteAddress, req.method, req.url]);
  let retry = true;
  const respond = (req, res) => {
    observe(req);
    req.resume();
    if (req.url === '/node-retry' && retry) {
      retry = false;
      return res.writeHead(503).end();
    }
    res.setHeader('Content-Type', 'text/html');
    res.end('fixture');
  };
  const origin = http.createServer(respond);
  // Ephemeral loopback certificate, trusted only by the fixture's TLS clients.
  const dir = fs.mkdtempSync('/tmp/proxy-fixture-');
  const keyPath = dir + '/key.pem';
  const certPath = dir + '/cert.pem';
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      keyPath,
      '-out',
      certPath,
    ],
    { stdio: 'ignore' },
  );
  const ca = fs.readFileSync(certPath);
  const secureOrigin = https.createServer({ cert: ca, key: fs.readFileSync(keyPath) }, respond);
  fs.unlinkSync(keyPath);
  fs.unlinkSync(certPath);
  fs.rmdirSync(dir);
  const websocket = new WebSocketServer({ server: origin });
  const secureSocket = new WebSocketServer({ server: secureOrigin });
  for (const server of [websocket, secureSocket]) {
    server.on('connection', (socket, req) => {
      observe(req);
      socket.send('connected');
    });
  }
  // Stable ports let the isolated observer independently count origin connections.
  const port = await listen(origin, 18080);
  const tlsPort = await listen(secureOrigin, 18443);
  const authority = host + ':' + port;
  const base = 'http://' + authority;
  const sockets = new Set();
  function makeProxy(localAddress) {
    const proxy = http.createServer((req, res) => {
      // Fixed upstream, no forwarding to arbitrary destinations or external DNS.
      if (!req.url.startsWith(base + '/')) return res.writeHead(403).end();
      const upstream = http.request(
        {
          host,
          port,
          localAddress,
          agent: false,
          method: req.method,
          path: req.url.slice(base.length),
        },
        reply => reply.pipe(res),
      );
      upstream.on('error', () => res.destroy());
      req.pipe(upstream);
    });
    proxy.on('connection', socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    proxy.on('connect', (req, peer, head) => {
      const encrypted = req.url === host + ':' + tlsPort;
      if (!encrypted && req.url !== authority) return peer.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      if (
        (encrypted || req.headers['proxy-authorization']) &&
        req.headers['proxy-authorization'] !== 'Basic Zml4dHVyZTp0ZXN0'
      )
        return peer.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
      const upstream = net.connect({ host, port: encrypted ? tlsPort : port, localAddress }, () => {
        peer.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        peer.pipe(upstream).pipe(peer);
      });
      for (const [a, b] of [
        [peer, upstream],
        [upstream, peer],
      ]) {
        a.on('error', () => b.destroy());
        a.on('close', () => b.destroy());
      }
    });
    return proxy;
  }
  const proxy = makeProxy(viaProxy);
  const second = makeProxy(alternate);
  const proxyPort = await listen(proxy, 18101);
  const secondPort = await listen(second, 18102);
  let network = { mode: 'proxy', protocol: 'http', host, port: proxyPort };
  let agent = createProxyAgent('http://fixture:test@' + host + ':' + proxyPort);
  const openSocket = async socketAgent => {
    const socket = new WebSocket('wss://' + host + ':' + tlsPort + '/node-socket', {
      agent: socketAgent,
      ca,
      handshakeTimeout: 3000,
    });
    try {
      return String((await once(socket, 'message'))[0]);
    } finally {
      socket.terminate();
    }
  };
  const upload = () =>
    new Promise((resolve, reject) => {
      const req = https.request(
        {
          host,
          port: tlsPort,
          path: '/node-upload',
          method: 'POST',
          agent,
          ca,
          signal: AbortSignal.timeout(3000),
        },
        res => {
          res.on('error', reject);
          res.on('end', () => resolve(res.statusCode));
          res.resume();
        },
      );
      req.on('error', reject);
      req.end('fixture');
    });
  const request = async (password, path = '/node-media') => {
    const dispatcher = createBaileysFetchDispatcher({
      ...network,
      authentication: { username: 'fixture', password },
    });
    try {
      const response = await fetch(base + path, { dispatcher, signal: AbortSignal.timeout(3000) });
      const body = await response.text();
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return body;
    } finally {
      await dispatcher.destroy();
    }
  };
  let browser;
  try {
    await (await fetch(base + '/control')).text();
    assert.deepEqual(observed.shift(), [host, 'GET', '/control']);
    for (let i = 0; i < 2; i++) assert.equal(await openSocket(agent), 'connected');
    const rejected = createProxyAgent('http://fixture:wrong@' + host + ':' + proxyPort);
    try {
      await assert.rejects(openSocket(rejected), /407/);
    } finally {
      rejected.destroy();
    }
    assert.equal(await request('test'), 'fixture');
    assert.equal(await upload(), 200);
    await assert.rejects(request('wrong'));
    assert.equal(observed.length, 4);
    await assert.rejects(request('test', '/node-retry'), /HTTP 503/);
    assert.equal(await request('test', '/node-retry'), 'fixture');
    assert.equal(await request('test', '/node-auxiliary'), 'fixture');
    const driver = process.argv[2] === 'chromium' ? new ChromiumBrowser() : new BraveBrowser();
    const coordinator = new BrowserRuntimeCoordinator(
      new ChromiumRuntimeProvider(driver, { source: 'built-in', displayName: driver.displayName }),
    );
    const launch = async leaseToken => {
      const plan = await coordinator.prepareDirectLaunch({
        sessionId: 'fixture',
        leaseToken,
        profilePath: '/tmp/proxy-smoke',
        headless: true,
        network,
        configuredArgs: ['--no-sandbox', '--disable-dev-shm-usage'],
      });
      browser = await puppeteer.launch({ ...plan.puppeteer, pipe: true, timeout: 15000 });
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      return page;
    };
    let page = await launch('fixture-1');
    await page.goto(base + '/browser');
    // Trigger ICE gathering without a remote peer or an external STUN service.
    const ice = process.argv.includes('--ice')
      ? await page.evaluate(async () => {
          const peer = new RTCPeerConnection({ iceServers: [] });
          try {
            peer.createDataChannel('fixture');
            await peer.setLocalDescription(await peer.createOffer());
            const deadline = performance.now() + 8000;
            while (peer.iceGatheringState !== 'complete' && performance.now() < deadline)
              await new Promise(resolve => setTimeout(resolve, 50));
            return peer.iceGatheringState;
          } finally {
            peer.close();
          }
        })
      : 'skipped';
    await page.evaluate(async () => {
      for (let i = 0; i < 2; i++)
        await new Promise((resolve, reject) => {
          const ws = new WebSocket('ws://' + location.host + '/browser-socket');
          ws.onmessage = () => {
            ws.close();
            resolve();
          };
          ws.onerror = () => reject(new Error('WebSocket failed'));
          setTimeout(() => reject(new Error('WebSocket timeout')), 3000);
        });
      await (await fetch('/upload', { method: 'POST', body: 'fixture' })).text();
      await (await fetch('/download')).text();
    });
    for (const path of ['/browser', '/upload', '/download', '/node-media'])
      assert.ok(observed.some(r => r[2] === path));
    for (const path of ['/node-socket', '/browser-socket']) assert.equal(observed.filter(r => r[2] === path).length, 2);
    await page.evaluate(() => localStorage.setItem('fixture', 'preserved'));
    await browser.close();
    browser = undefined;
    agent.destroy();
    proxy.close();
    for (const socket of sockets) socket.destroy();
    const boundary = observed.length;
    assert.ok(observed.every(r => r[0] === viaProxy));
    network = { ...network, port: secondPort };
    agent = createProxyAgent('http://fixture:test@' + host + ':' + secondPort);
    assert.equal(await openSocket(agent), 'connected');
    assert.equal(await upload(), 200);
    assert.equal(await request('test'), 'fixture');
    page = await launch('fixture-2');
    await page.goto(base + '/reassigned');
    assert.equal(await page.evaluate(() => localStorage.getItem('fixture')), 'preserved');
    for (const path of ['/node-socket', '/node-upload', '/node-media', '/reassigned'])
      assert.ok(observed.slice(boundary).some(r => r[2] === path));
    assert.ok(observed.slice(boundary).every(r => r[0] === alternate));
    second.close();
    for (const socket of sockets) socket.destroy();
    const beforeOutage = observed.length;
    await assert.rejects(openSocket(agent));
    await assert.rejects(upload());
    await assert.rejects(request('test'));
    await assert.rejects(page.goto(base + '/must-fail'));
    assert.equal(observed.length, beforeOutage);
    if (ice !== 'skipped') assert.equal(ice, 'complete', 'WebRTC ICE gathering did not complete');
    console.log(
      JSON.stringify({
        browser: driver.type,
        proxiedRequests: observed.length,
        directControl: 1,
        unexpectedDirect: 0,
        proxyOutageBlocked: true,
        mediaRetry: true,
        secondProxyRequests: beforeOutage - boundary,
        browserStoragePreserved: true,
        iceGathering: ice,
      }),
    );
  } finally {
    agent.destroy();
    if (browser) await browser.close();
    for (const socket of sockets) socket.destroy();
    for (const server of [websocket, secureSocket]) {
      for (const client of server.clients) client.terminate();
      server.close();
    }
    if (proxy.listening) proxy.close();
    if (second.listening) second.close();
    origin.close();
    origin.closeAllConnections();
    secureOrigin.close();
    secureOrigin.closeAllConnections();
  }
}
main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
