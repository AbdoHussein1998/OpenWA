import * as http from 'node:http';
import type { Duplex } from 'node:stream';
import { createHash, randomUUID } from 'node:crypto';
import { assertLocalBrowserCdpEndpoint } from '../browser-cdp-endpoint-policy';
import { BrowserProbeCdpClient, type BrowserProbeConnection } from '../runtime/browser-probe-cdp-client';
import type { BrowserCompatibilityCheck, BrowserCompatibilityCheckId } from '../contracts/browser-compatibility-result';

function status(id: BrowserCompatibilityCheckId, passed: boolean, code: string): BrowserCompatibilityCheck {
  return Object.freeze({ id, status: passed ? 'passed' as const : 'failed' as const,
    ...(!passed ? { reasonCode: code } : {}) });
}

/** Private HTTP origin; no remote navigation, WhatsApp session or credentials. */
class LocalCapabilityOrigin {
  private readonly server: http.Server;
  private constructor(server: http.Server, readonly origin: string, readonly websocket: string,
    private readonly upgraded: Set<Duplex>, readonly page: string,
    readonly observed: { navigation: boolean; websocket: boolean }) { this.server = server; }
  static async start(): Promise<LocalCapabilityOrigin> {
    const upgraded = new Set<Duplex>();
    const nonce = randomUUID();
    const pagePath = `/probe/${nonce}`;
    const wsPath = `/echo/${nonce}`;
    const observed = { navigation: false, websocket: false };
    const server = http.createServer((request, response) => {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      if (request.url === '/probe-sw.js') {
        response.writeHead(200, { 'Content-Type': 'application/javascript', 'Service-Worker-Allowed': '/' });
        response.end('self.addEventListener("install",()=>self.skipWaiting());self.addEventListener("activate",e=>e.waitUntil(self.clients.claim()));');
      } else if (request.url === pagePath && request.method === 'GET') {
        observed.navigation = true;
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'self'; connect-src 'self' ws:; worker-src 'self'; script-src 'none'" });
        response.end('<!doctype html><html><head><title>OpenWA capability probe</title></head><body>OpenWA</body></html>');
      } else { response.writeHead(404); response.end(); }
    });
    server.on('upgrade', (req, socket) => {
      upgraded.add(socket); socket.on('close', () => upgraded.delete(socket));
      const key = req.headers['sec-websocket-key'];
      if (req.url !== wsPath || req.headers.origin !== `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}` || typeof key !== 'string' || !/^[a-zA-Z0-9+/]{22}==$/.test(key)) {
        socket.destroy(); return;
      }
      observed.websocket = true;
      const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('PROBE_ORIGIN_UNAVAILABLE');
    return new LocalCapabilityOrigin(server, `http://127.0.0.1:${address.port}`, `ws://127.0.0.1:${address.port}${wsPath}`, upgraded, `http://127.0.0.1:${address.port}${pagePath}`, observed);
  }
  async stop(): Promise<void> {
    for (const socket of this.upgraded) socket.destroy();
    const closed = new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()));
    this.server.closeAllConnections();
    await closed;
  }
}

// These are fixed OpenWA-authored tests. Never accept plugin-provided scripts.
const DOM_SCRIPT = `(()=>!!document.body && document.title==='OpenWA capability probe' && typeof fetch==='function' && typeof Promise==='function')()`;
const WS_SCRIPT = `(async()=>new Promise(resolve=>{let done=false;const finish=v=>{if(!done){done=true;resolve(v)}};const t=setTimeout(()=>finish(false),1700);try{const ws=new WebSocket(__WS__);ws.onopen=()=>{clearTimeout(t);ws.close();finish(true)};ws.onerror=()=>{clearTimeout(t);finish(false)}}catch{clearTimeout(t);finish(false)}}))()`;
const SERVICE_WORKER_SCRIPT = `(async()=>{if(!('serviceWorker' in navigator))return false;try{const reg=await navigator.serviceWorker.register('/probe-sw.js');await reg.unregister();return true}catch{return false}})()`;
const INDEX_SCRIPT = `(async()=>{if(!globalThis.indexedDB)return false;const name='openwa-i4-'+Math.random();let db;try{db=await new Promise((resolve,reject)=>{const r=indexedDB.open(name,2);r.onupgradeneeded=()=>{const s=r.result.createObjectStore('entries',{keyPath:'id'});s.createIndex('byValue','value')};r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});const value=await new Promise((resolve,reject)=>{const tx=db.transaction('entries','readwrite');tx.objectStore('entries').put({id:'one',value:'success'});tx.oncomplete=()=>resolve(true);tx.onerror=()=>reject(tx.error)});const index=await new Promise((resolve,reject)=>{const tx=db.transaction('entries','readonly');const r=tx.objectStore('entries').index('byValue').openCursor();r.onsuccess=()=>resolve(r.result?.value?.value==='success');r.onerror=()=>reject(r.error)});return value&&index}catch{return false}finally{try{db?.close();indexedDB.deleteDatabase(name)}catch{}}})()`;
const TRANSACTION_SCRIPT = `(async()=>{if(!globalThis.indexedDB)return false;const name='openwa-i4-tx-'+Math.random();let db;try{db=await new Promise((resolve,reject)=>{const r=indexedDB.open(name,1);r.onupgradeneeded=()=>r.result.createObjectStore('s');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});const aborted=await new Promise(resolve=>{const tx=db.transaction('s','readwrite');tx.objectStore('s').put('should-rollback','x');tx.onabort=()=>resolve(true);tx.oncomplete=()=>resolve(false);tx.abort()});const value=await new Promise((resolve,reject)=>{const r=db.transaction('s','readonly').objectStore('s').get('x');r.onsuccess=()=>resolve(r.result===undefined);r.onerror=()=>reject(r.error)});return aborted&&value}catch{return false}finally{try{db?.close();indexedDB.deleteDatabase(name)}catch{}}})()`;
const STORAGE_SCRIPT = `(()=>{try{localStorage.setItem('openwa-i4','checked');document.cookie='openwa_i4_probe=1; Path=/; SameSite=Strict';const ok=localStorage.getItem('openwa-i4')==='checked'&&document.cookie.includes('openwa_i4_probe=1');localStorage.removeItem('openwa-i4');document.cookie='openwa_i4_probe=; Max-Age=0; Path=/';return ok}catch{return false}})()`;

/** CDP/page probes; restart durability and WhatsApp login require separate checks.
 * Protected transports must be supplied by an independently trusted scope owner.
 * The existing local HTTP origin still requires an authorized route from that
 * scope; no network policy is changed to make the origin reachable. */
export class BrowserCdpCapabilityProbe {
  async check(browserWSEndpoint: BrowserProbeConnection, assertOwned?: () => Promise<void>): Promise<readonly BrowserCompatibilityCheck[]> {
    if (typeof browserWSEndpoint === 'string') assertLocalBrowserCdpEndpoint(browserWSEndpoint);
    else if (!assertOwned) throw new Error('CDP_PROBE_OWNERSHIP_CHECK_REQUIRED');
    await assertOwned?.();
    const origin = await LocalCapabilityOrigin.start();
    let cdp: BrowserProbeCdpClient | undefined;
    const results: BrowserCompatibilityCheck[] = [];
    let targetId: string | undefined;
    try {
      const client = cdp = new BrowserProbeCdpClient(browserWSEndpoint, 30_000);
      await client.connect();
      await assertOwned?.();
      const target = await client.execute('Target.createTarget', {url: 'about:blank'});
      if (typeof target.targetId !== 'string') throw new Error('CDP_PROBE_TARGET_FAILED');
      targetId = target.targetId;
      const attach = await client.execute('Target.attachToTarget', {targetId, flatten: true});
      if (typeof attach.sessionId !== 'string') throw new Error('CDP_PROBE_ATTACH_FAILED');
      const session = attach.sessionId;
      const navigation = await client.execute('Page.navigate', {url: origin.page}, session);
      const originBlocked = navigation.errorText === 'net::ERR_BLOCKED_BY_ADMINISTRATOR';
      let ready = false;
      for (let n = 0; n < 20 && !ready; n++) {
        const r = await client.execute('Runtime.evaluate', {expression: 'document.readyState', returnByValue: true}, session);
        ready = ['interactive','complete'].includes((r.result as {value?: string} | undefined)?.value ?? '');
        if (ready) {
          const where = await client.execute('Runtime.evaluate', {expression: 'location.href', returnByValue: true}, session);
          ready = (where.result as {value?: string} | undefined)?.value === origin.page && origin.observed.navigation;
        }
        if (!ready) await new Promise(resolve => setTimeout(resolve, 50));
      }
      results.push(originBlocked ? {id:'navigation', status:'not-tested', reasonCode:'LOCAL_ORIGIN_DENIED_BY_POLICY'} :
        status('navigation', ready && !navigation.errorText, 'BROWSER_NAVIGATION_FAILED'));
      const evaluate = async (expression: string): Promise<boolean> => {
        const response = await client.execute('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true}, session);
        return !response.exceptionDetails && (response.result as {value?: boolean} | undefined)?.value === true;
      };
      const operations: readonly [BrowserCompatibilityCheckId, string, string][] = [
        ['dom-and-web-apis', DOM_SCRIPT, 'WEB_APIS_UNAVAILABLE'],
        ['websocket-network', WS_SCRIPT.replace('__WS__', JSON.stringify(origin.websocket)), 'WEBSOCKET_UNAVAILABLE'],
        ['service-worker', SERVICE_WORKER_SCRIPT, 'SERVICE_WORKER_UNAVAILABLE'],
        ['indexeddb-indexes', INDEX_SCRIPT, 'INDEXEDDB_INDEXES_UNAVAILABLE'],
        ['indexeddb-transactions', TRANSACTION_SCRIPT, 'INDEXEDDB_TRANSACTIONS_UNAVAILABLE'],
        ['storage-local-access', STORAGE_SCRIPT, 'LOCAL_STORAGE_COOKIES_UNAVAILABLE'],
      ];
      for (const [id, expression, code] of operations) {
        if (!ready && originBlocked) {
          results.push({id, status:'not-tested', reasonCode:'LOCAL_ORIGIN_DENIED_BY_POLICY'});
          continue;
        }
        try { results.push(status(id, ready && await evaluate(expression) && (id !== 'websocket-network' || origin.observed.websocket), code)); }
        catch { results.push({id, status: 'not-tested', reasonCode: 'FEATURE_PROBE_ERROR'}); }
      }
      await assertOwned?.();
      return results;
    } finally {
      if (targetId && cdp) { try { await cdp.execute('Target.closeTarget', {targetId}); } catch { /* report separately through I3 safety checks */ } }
      cdp?.close();
      await origin.stop();
    }
  }
}
