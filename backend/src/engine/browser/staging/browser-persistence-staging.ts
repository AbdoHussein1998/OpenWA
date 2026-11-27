import * as http from 'node:http';
import { randomBytes } from 'node:crypto';
import { assertLocalBrowserCdpEndpoint } from '../browser-cdp-endpoint-policy';

/**
 * Host-controlled staging fixture; never imports a browser plugin's JS.
 * Real Puppeteer is injected by an operator-only staging runner. This class
 * NEVER attempts WhatsApp login and NEVER updates a trusted readiness report.
 */
export interface StagingPage {
  goto(url: string, options?: { waitUntil: 'load' }): Promise<unknown>;
  evaluate<R>(fn: (...args: any[]) => R | Promise<R>, ...args: any[]): Promise<R>;
  close(): Promise<void>;
}
export interface StagingPuppeteerBrowser {
  newPage(): Promise<StagingPage>;
  disconnect(): Promise<void>;
}
export interface StagingOwnedBrowserSession {
  readonly browserWSEndpoint: string;
  assertCdpOwned(): Promise<void>;
  stopAndVerify(): Promise<void>;
}
export interface StagingSessionFactory {
  /** Both calls MUST use the same exclusive profile lease and pinned package. */
  openSameProfile(): Promise<StagingOwnedBrowserSession>;
}
export interface StagingPuppeteer {
  connect(options: { browserWSEndpoint: string }): Promise<StagingPuppeteerBrowser>;
}
export interface BrowserStagingPersistenceEvidence {
  readonly kind: 'local-persistence-only';
  readonly indexedDbIndexesAndTransactions: boolean;
  readonly cookieRestored: boolean;
  readonly localStorageRestored: boolean;
  readonly serviceWorkerRestored: boolean;
  readonly processStopVerifiedTwice: boolean;
  readonly whatsappAuthenticationTested: false;
}

async function serveOrigin(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    if (req.url === '/sw.js') {
      res.writeHead(200, { 'content-type': 'application/javascript', 'cache-control': 'no-store',
        'service-worker-allowed': '/' });
      res.end('self.addEventListener("fetch", function() {});');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end('<!doctype html><title>OpenWA signed-browser staging</title><main>Isolated test</main>');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('STAGING_ORIGIN_FAILED');
  return { url: `http://127.0.0.1:${addr.port}`, close: () => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }) };
}

async function withOwnedPage<R>(sessionFactory: StagingSessionFactory, puppeteer: StagingPuppeteer,
  action: (page: StagingPage) => Promise<R>): Promise<R> {
  const session = await sessionFactory.openSameProfile();
  let connection: StagingPuppeteerBrowser | undefined;
  let page: StagingPage | undefined;
  let failure: unknown;
  let result: R | undefined;
  try {
    assertLocalBrowserCdpEndpoint(session.browserWSEndpoint);
    await session.assertCdpOwned();
    connection = await puppeteer.connect({ browserWSEndpoint: session.browserWSEndpoint });
    await session.assertCdpOwned();
    page = await connection.newPage();
    result = await action(page);
    await session.assertCdpOwned();
  } catch (error) { failure = error; }
  // Cleanup failures must not prevent attempting owned process termination.
  const cleanupFailures: unknown[] = [];
  for (const cleanup of [() => page?.close(), () => connection?.disconnect()]) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.resolve().then(cleanup), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('STAGING_CLEANUP_TIMEOUT')), 5_000);
      })]);
    } catch (error) { cleanupFailures.push(error); }
    finally { if (timer) clearTimeout(timer); }
  }
  try { await session.stopAndVerify(); }
  catch (error) {
    // A failed stop cannot be disguised by an earlier test failure.
    throw new AggregateError([...(failure ? [failure] : []), ...cleanupFailures, error], 'STAGING_PROCESS_STOP_UNVERIFIED');
  }
  if (failure) throw failure;
  if (cleanupFailures.length) throw new AggregateError(cleanupFailures, 'STAGING_PAGE_CLEANUP_FAILED');
  return result as R;
}

/** A real close/relaunch on the same browser profile, not just reopening a page. */
export async function probeDurableBrowserProfile(factory: StagingSessionFactory,
  puppeteer: StagingPuppeteer): Promise<BrowserStagingPersistenceEvidence> {
  const origin = await serveOrigin();
  const nonce = randomBytes(16).toString('hex');
  try {
    const initialized = await withOwnedPage(factory, puppeteer, async page => {
      await page.goto(origin.url, { waitUntil: 'load' });
      return page.evaluate(async (challenge: string) => {
        const opened = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open('openwa-staging-profile-v1', 2);
          request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains('objects')) {
              const store = db.createObjectStore('objects', { keyPath: 'id' });
              store.createIndex('by_challenge', 'challenge', { unique: true });
            }
          };
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        try {
          await new Promise<void>((resolve, reject) => {
            const tx = opened.transaction('objects', 'readwrite');
            tx.objectStore('objects').put({ id: 'persist', challenge });
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
          });
          localStorage.setItem('openwa-staging-profile', challenge);
          document.cookie = `openwa_staging_profile=${challenge}; Path=/; Max-Age=3600; SameSite=Strict`;
          await navigator.serviceWorker.register('/sw.js');
          const registration = await Promise.race([navigator.serviceWorker.ready,
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error('STAGING_SERVICE_WORKER_TIMEOUT')), 4_000))]);
          return Boolean(registration.active);
        } finally { opened.close(); }
      }, nonce);
    });
    const restored = await withOwnedPage(factory, puppeteer, async page => {
      await page.goto(origin.url, { waitUntil: 'load' });
      return page.evaluate(async (challenge: string) => {
        const localStorageRestored = localStorage.getItem('openwa-staging-profile') === challenge;
        const cookieRestored = document.cookie.split(';').some(part => part.trim() === 'openwa_staging_profile=' + challenge);
        const serviceWorkerRestored = !!(await navigator.serviceWorker.getRegistration('/'))?.active;
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open('openwa-staging-profile-v1', 2);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        let indexedDbIndexesAndTransactions = false;
        try {
          indexedDbIndexesAndTransactions = await new Promise<boolean>((resolve, reject) => {
            const transaction = db.transaction('objects', 'readonly');
            const idx = transaction.objectStore('objects').index('by_challenge');
            const request = idx.get(challenge);
            request.onsuccess = () => resolve(request.result?.id === 'persist');
            request.onerror = () => reject(request.error);
          });
        } finally { db.close(); }
        localStorage.removeItem('openwa-staging-profile');
        document.cookie = 'openwa_staging_profile=; Max-Age=0; Path=/';
        return { indexedDbIndexesAndTransactions, cookieRestored,
          localStorageRestored, serviceWorkerRestored };
      }, nonce);
    });
    return Object.freeze({ kind: 'local-persistence-only',
      indexedDbIndexesAndTransactions: initialized && restored.indexedDbIndexesAndTransactions,
      cookieRestored: restored.cookieRestored,
      localStorageRestored: restored.localStorageRestored,
      serviceWorkerRestored: restored.serviceWorkerRestored,
      processStopVerifiedTwice: true,
      whatsappAuthenticationTested: false });
  } finally { await origin.close(); }
}
