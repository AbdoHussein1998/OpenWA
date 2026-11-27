import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('../backend/package.json', import.meta.url));
const puppeteer = require('puppeteer');
const dist = fileURLToPath(new URL('../frontend/dist/', import.meta.url));
const chrome = process.env.OPENWA_ACCEPTANCE_CHROME;
assert.ok(chrome, 'Set OPENWA_ACCEPTANCE_CHROME to a local Chrome or Chromium executable');
assert.ok(existsSync(join(dist, 'index.html')), 'Build the dashboard first');

const proxy = {
  id: '0a941dac-a965-45e7-b318-74ae8be134f0',
  name: 'Stage Fixture Proxy',
  scheme: 'http',
  host: 'example.test',
  port: 8080,
  status: 'DEPLOYED',
  assignedCount: 1,
  capacity: 5,
  freeCount: 4,
  authenticationConfigured: true,
  secretRequired: false,
};
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.webp': 'image/webp' };
let role = 'admin';
let proxyRequests = 0;
const server = createServer((request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  if (pathname.startsWith('/api/')) {
    if (pathname.startsWith('/api/admin/prox')) proxyRequests++;
    const fixtures = {
      '/api/auth/validate': { valid: true, role },
      '/api/admin/proxies/capabilities': { registryEnabled: true, mutationsEnabled: false },
      '/api/admin/proxies': [proxy],
    };
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(fixtures[pathname] ?? {}));
    return;
  }
  const asset = /^(?:\/assets\/[\w.-]+|\/favicon\.svg|\/openwa_logo\.webp)$/.test(pathname);
  const file = join(dist, asset ? pathname : 'index.html');
  if ((!asset && pathname !== '/' && pathname !== '/admin/proxies') || !existsSync(file)) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});

server.listen(0, '127.0.0.1');
let browser;
try {
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  for (const [name, width, height] of [['desktop', 1440, 900], ['mobile', 390, 844], ['viewer', 390, 844]]) {
    role = name === 'viewer' ? 'viewer' : 'admin';
    proxyRequests = 0;
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    await page.setViewport({ width, height });
    await page.setRequestInterception(true);
    page.on('request', request => {
      const url = request.url();
      return url.startsWith(origin + '/') || url.startsWith('data:') ? request.continue() : request.abort();
    });
    await page.evaluateOnNewDocument(() => {
      localStorage.setItem('openwa_api_key', 'synthetic-ui-fixture');
      localStorage.setItem('i18nextLng', 'en');
    });
    await page.goto(origin + '/admin/proxies', { waitUntil: 'domcontentloaded' });
    if (role === 'viewer') {
      await page.waitForFunction(() => location.pathname !== '/admin/proxies');
      assert.equal(proxyRequests, 0, 'Viewer must never fetch proxy administration data');
    } else {
      await page.waitForFunction(name => document.body.innerText.includes(name), {}, proxy.name);
      const state = await page.evaluate(() => {
        const buttons = [...document.querySelectorAll('button')];
        return {
          deleteDisabled: buttons.find(button => button.textContent.trim() === 'Delete')?.disabled,
          assignmentDisabled: buttons.find(button => button.textContent.trim() === 'Assign / reassign')?.disabled,
          width: document.documentElement.scrollWidth,
        };
      });
      assert.deepEqual(state, { deleteDisabled: true, assignmentDisabled: true, width });
      await page.keyboard.press('Tab');
      assert.ok(await page.evaluate(() => document.activeElement !== document.body), 'Keyboard focus reached the dashboard');
      if (process.env.OPENWA_ACCEPTANCE_SCREENSHOTS) {
        await page.screenshot({ path: join(process.env.OPENWA_ACCEPTANCE_SCREENSHOTS, name + '.png') });
      }
    }
    await context.close();
    console.log('PASS ' + name);
  }
} finally {
  await browser?.close();
  server.close();
}
