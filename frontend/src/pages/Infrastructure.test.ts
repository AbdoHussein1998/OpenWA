// Render smoke test for the Infrastructure page under the bare `node --test` runner. Mirrors
// Chats.test.ts's harness: same providers, same fetch-stub-with-recorded-calls approach, same
// loader hooks. This page could not be imported by the harness at all before this file existed —
// it imports four SVG icons, and the loader only handled .css/.json/.tsx/.ts (see the `.svg`
// branch added to vite-shim-hooks.mjs alongside this test).
//
// Providers: QueryClientProvider (four GET queries: status/config/engines/current-engine) →
// RoleProvider (harmless here, kept for parity with App.tsx) → ToastProvider (useToast throws
// without it). No Router — the page uses no router hooks.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { InfraStatus, SavedConfig, Engine, BrowserInventory, BrowserProbeResult } from '../services/api';
import type { BrowserPluginCapabilities, BrowserPluginJob } from '../types/browserPlugins';
import type { installJsdomGlobals as installJsdomGlobalsFn } from '../test-helpers/jsdom.ts';

// ── Fixtures + fetch stub ────────────────────────────────────────────────────

// database.host is kept IDENTICAL between /status and /config on purpose: both the live-seed
// effect (from infraStatus) and the saved-config hydrate effect write dbConfig.host, and which one
// wins depends on which query settles last — a race this test does not want to pin. username,
// database name, schema and pool size are written ONLY by the saved-config effect, so asserting on
// those (not host) is what actually proves /config hydration without being timing-sensitive.
const INFRA_STATUS: InfraStatus = {
  database: { connected: true, type: 'postgres', host: 'shared-db-host', builtIn: false },
  redis: { enabled: false, connected: false, host: 'localhost', port: 6379, builtIn: false },
  queue: { enabled: false, webhooks: { pending: 0, completed: 0, failed: 0 } },
  storage: { type: 'local', path: './data/media', builtIn: false },
  engine: { type: 'whatsapp-web.js', headless: true },
};

const SAVED_CONFIG: SavedConfig = {
  database: {
    type: 'postgres',
    builtIn: false,
    host: 'shared-db-host',
    port: '6543',
    username: 'openwa_admin',
    database: 'openwa_prod',
    schema: 'appschema',
    poolSize: 7,
    sslEnabled: false,
    sslRejectUnauthorized: true,
    passwordSet: true,
  },
  redis: { enabled: false, builtIn: false, host: 'localhost', port: '6379', passwordSet: false },
  queue: { enabled: false },
  storage: {
    type: 'local',
    builtIn: false,
    localPath: './data/media',
    s3Bucket: '',
    s3Region: 'ap-southeast-1',
    s3Endpoint: '',
    s3CredentialsSet: false,
  },
  // headless: false deliberately differs from the component's useState default (true) — asserting
  // it reads false is what proves this field came from /config, not from the initial state.
  engine: {
    type: 'whatsapp-web.js',
    headless: false,
    sessionDataPath: '/data/custom-sessions',
    browserArgs: '--headless=new --custom-flag',
    browserType: 'brave',
    browserExecutablePath: '/opt/brave/brave',
    browserProfileBasePath: './data/brave-profiles',
  },
};

const ENGINES: Engine[] = [
  {
    id: 'whatsapp-web.js',
    name: 'WhatsApp Web (Puppeteer)',
    enabled: true,
    features: [],
    library: { name: 'whatsapp-web.js', version: '1.34.7' },
  },
  { id: 'baileys', name: 'Baileys', enabled: true, features: [] },
];

const CURRENT_ENGINE = { engineType: 'whatsapp-web.js' };

// Per-test fixture swaps for the three responses whose disagreement the engine-pin tests turn on
// (running engine vs saved engine vs whether ENGINE_TYPE is pinned). Reset in afterEach so the
// smoke tests above keep seeing the stock fixtures.
const BROWSER_INVENTORY: BrowserInventory = {
  drivers: [
    { type: 'brave', displayName: 'Brave', source: 'built-in', available: true,
      executablePath: '/opt/brave/brave', check: 'filesystem-only' },
    { type: 'chromium', displayName: 'Chromium', source: 'built-in', available: true,
      executablePath: '/usr/bin/chromium', check: 'filesystem-only' },
  ],
  selection: {
    running: { type: 'brave', executablePath: '/opt/brave/brave', profileBasePath: './data/brave-profiles' },
    configured: { type: 'brave', executablePath: '/opt/brave/brave', profileBasePath: './data/brave-profiles' },
    pendingRestart: false, envPinned: [], activation: 'restart-required', blockedByPluginOverride: false,
  },
};
const PLUGIN_CAPABILITIES: BrowserPluginCapabilities = {
  schemaVersion: 1, automaticInstallationReadiness: true, installationEnabled: true, unifiedUploadEnabled: true, installPreviewEnabled: true,
  maxUnifiedZipBytes: 1048576, maxSignedZipBytes: 1048576, catalogInstallEnabled: false,
  hostPreflightEnabled: false, permissionPreparationEnabled: false, compatibilityVerificationEnabled: false,
  trustedCompatibilityReportsEnabled: false, versionedActivationEnabled: false, disableOrRemoveEnabled: false,
  jobEventStreamingEnabled: false, optionalFeaturePolicy: 'warn-only',
};
const PLUGIN_JOB: BrowserPluginJob = {
  id: '12345678-1234-1234-1234-123456789abc', state: 'staging', revision: 1, progressPercent: 50,
  package: { providerId: 'test-browser', version: '1.0.0', artifactSha256: 'a'.repeat(64), runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' },
  createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
  download: { artifactId: 'engine', attempt: 1, bytesReceived: 512, totalBytes: 1024 },
};
let overrides: {
  status?: InfraStatus;
  saved?: SavedConfig;
  currentEngine?: { engineType: string };
  browsers?: BrowserInventory;
  browsersError?: boolean;
  browserProbe?: BrowserProbeResult;
  pluginCapabilities?: BrowserPluginCapabilities;
  pluginJob?: BrowserPluginJob;
  pluginJobError?: { status: number; code?: string };
  unknownPublisher?: boolean;
  installedPlugin?: boolean;
  installedReady?: boolean;
  uploadResponseGate?: Promise<void>;
} = {};

// ENGINE_TYPE supplied by the container environment, so the dashboard cannot change it.
const PINNED_STATUS: InfraStatus = { ...INFRA_STATUS, envPinned: ['ENGINE_TYPE'] };

// The operator's saved choice, deliberately DIFFERENT from the running engine — that disagreement is
// the whole subject of these tests, and the stock fixtures agree on whatsapp-web.js.
const SAVED_BAILEYS: SavedConfig = { ...SAVED_CONFIG, engine: { ...SAVED_CONFIG.engine, type: 'baileys' } };

// Saved storage differs from the running one — the "saved, awaiting restart" state, with no pin.
const SAVED_STORAGE_DRIFT: SavedConfig = { ...SAVED_CONFIG, storage: { ...SAVED_CONFIG.storage, type: 's3' } };

const PENDING_RESTART_NOTE = 'Saved, but not applied yet — restart the server for this change to take effect.';

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface FetchCall {
  method: string;
  path: string;
  body?: unknown;
}

const fetchCalls: FetchCall[] = [];
let loggingStreamSignal: AbortSignal | null | undefined;
const readLoggingStreamSignal = (): AbortSignal | null | undefined => loggingStreamSignal;

function resetFetchCalls(): void {
  fetchCalls.length = 0;
}

function findFetchCall(method: string, path: string): FetchCall | undefined {
  return fetchCalls.find(c => c.method === method && c.path === path);
}

// URL router for every endpoint the page can hit. Anything else 404s loudly rather than resolving
// into a confusing downstream failure.
//
// ⚠️ /api/health/ready is NOT under /api/infra — routing it on an /api/infra prefix would 404 it
// and drop checkServerHealth into its up-to-60-attempt, 1s-interval poll. It is stubbed here for
// completeness even though none of the three cases below drive the restart flow far enough to hit it.
function installFetchStub(): void {
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    const path = url.replace(/^https?:\/\/[^/]+/, '');

    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    if (init?.body instanceof FormData) body = init.body;
    fetchCalls.push({ method, path, body });
    if (path === '/api/infra/browsers/plugins/capabilities' && method === 'GET' && overrides.pluginCapabilities)
      return Promise.resolve(jsonResponse(overrides.pluginCapabilities));
    if (path === '/api/infra/browsers/plugins' && method === 'GET') return Promise.resolve(jsonResponse([]));
    if (path === '/api/infra/browsers/plugins/publishers' && method === 'GET') return Promise.resolve(jsonResponse([]));
    if (path === '/api/infra/browsers/catalog' && method === 'GET') return Promise.resolve(jsonResponse({
      generation: 1, stale: false, entries: [...BROWSER_INVENTORY.drivers.map(driver => ({
        descriptor: { reference: { origin: 'built-in', providerId: driver.type, version: 'built-in' }, displayName: driver.displayName,
          runtimeKind: 'chromium-direct', profileKind: 'chromium-user-data-dir' }, readiness: 'host-check-required', verifiedNetworkSupport: 'unknown',
      })), ...(overrides.installedPlugin ? [{descriptor: { reference: {origin: 'installed-package', providerId: 'test-browser', version: '1.0.0', artifactSha256: 'a'.repeat(64)}, displayName: 'Test Browser', runtimeKind: 'managed-cdp', profileKind: 'isolated-volume'}, readiness: overrides.installedReady ? 'recorded-evidence' : 'blocked', verifiedNetworkSupport: 'unknown', packageState: overrides.installedReady ? 'compatible' : 'installed'}] : [])],
    }));
    if (path === '/api/infra/browsers/activation/status' && method === 'GET') return Promise.resolve(jsonResponse({
      strategy: null, direct: { phase: 'idle' }, managed: { phase: 'idle', operationId: null, revision: null, previouslyReadyCount: null,
        featureWarningCodes: [], currentRuntime: { initialized: true, ready: true, reference: null }, activeReference: null,
        activationEnabled: overrides.installedReady === true, optionalFeaturePolicy: 'warn-only' },
    }));
    if (path === '/api/infra/browsers/plugins/test-browser/versions/1.0.0/activation-preview' && method === 'GET') return Promise.resolve(jsonResponse({
      providerId: 'test-browser', version: '1.0.0', artifactSha256: 'a'.repeat(64), runtimeKind: 'managed-cdp', profileKind: 'isolated-volume',
      compatibilityStatus: overrides.installedReady ? 'ready' : 'blocked', hostRunnable: overrides.installedReady === true, hostFindings: [], warnings: [], blockers: overrides.installedReady ? [] : ['V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED'], mayActivate: overrides.installedReady === true, noSessionsChanged: true,
    }));
    if (path === '/api/infra/browsers/activate' && method === 'POST') return Promise.resolve(jsonResponse({ accepted: true, restarting: true, operationId: 'test-op' }));
    if (path === '/api/infra/browsers/plugins/install' && method === 'POST') return (overrides.uploadResponseGate ?? Promise.resolve()).then(() => overrides.unknownPublisher
      ? jsonResponse({ message: 'PUBLISHER_NOT_TRUSTED' }, 400) : jsonResponse({ ...PLUGIN_JOB, kind: 'package', terminal: false }));
    if (path === '/api/infra/browsers/plugins/test-browser/versions/1.0.0/recheck' && method === 'POST') return Promise.resolve(jsonResponse({
      providerId: 'test-browser', version: '1.0.0', artifactSha256: 'a'.repeat(64), revision: 1,
      checkedAt: new Date(0).toISOString(), state: 'blocked', packageState: 'installed', activationEligible: false, noSessionsChanged: true,
      readiness: {hostRunnable: true, declaredProxyMode: 'none', verifiedNetworkSupport: 'unknown', nativeProbe: 'not-run', blockers: ['V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED']},
    }));
    if (path === '/api/infra/browsers/plugins/jobs/' + PLUGIN_JOB.id && method === 'GET')
      return Promise.resolve(overrides.pluginJobError ? jsonResponse({ code: overrides.pluginJobError.code }, overrides.pluginJobError.status) : jsonResponse(overrides.pluginJob ?? PLUGIN_JOB));

    if (method === 'GET' && path === '/api/infra/logs/stream') {
      loggingStreamSignal = init?.signal;
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('event: ready\ndata: {}\n\n')); },
      }), { headers: { 'Content-Type': 'text/event-stream' } }));
    }
    if (method === 'GET' && path === '/api/infra/logs/status') return Promise.resolve(jsonResponse({
      retentionDays: 30, archiveLevel: 'trace', consoleLevel: 'info', writerFailed: false, droppedEvents: 0,
      backlogBytes: 0, databaseAvailable: true, failureReason: null, lastArchiveAt: null,
      hotStorage: { enabled: true, available: true, retentionHours: 24, scanAgeMs: 20,
        stream: { mode: 'websocket', connected: true, pendingRecords: 2, pendingBytes: 512, latencyMs: 83, reconnects: 0 }, completeness: 'partial', issues: ['source_backlog'] },
    }));
    if (method === 'GET' && path === '/api/infra/logs/statistics?range=24h') return Promise.resolve(jsonResponse({
      countedEvents: 10000, truncated: true, byLevel: { info: 10000 }, hourly: [], coverage: { completeness: 'best_effort', issues: [] },
    }));
    if (method === 'GET' && path.startsWith('/api/infra/logs?')) return Promise.resolve(jsonResponse({
      events: [{ eventId: 'event-one', timestamp: '2026-11-24T12:00:00.000Z', level: 'warn', eventType: 'engine.browser.death_observed', sessionId: 'session-one' }],
      nextCursor: null, from: '2026-11-23T12:00:00.000Z', to: '2026-11-24T12:00:00.000Z', coverage: { completeness: 'best_effort', issues: [] },
    }));
    if (method === 'GET' && path === '/api/infra/status')
      return Promise.resolve(jsonResponse(overrides.status ?? INFRA_STATUS));
    if (method === 'GET' && path === '/api/infra/config')
      return Promise.resolve(jsonResponse(overrides.saved ?? SAVED_CONFIG));
    if (method === 'GET' && path === '/api/infra/browsers')
      return Promise.resolve(overrides.browsersError
        ? jsonResponse({ message: 'Phase 3 endpoint unavailable' }, 404)
        : jsonResponse(overrides.browsers ?? BROWSER_INVENTORY));
    if (method === 'POST' && path === '/api/infra/browsers/validate') {
      const config = body as { type: string };
      return Promise.resolve(jsonResponse(overrides.browserProbe ?? {
        type: config.type, available: true, check: 'filesystem-only', executablePath: '/usr/bin/chromium',
      }));
    }
    if (method === 'GET' && path === '/api/infra/engines') return Promise.resolve(jsonResponse(ENGINES));
    if (method === 'GET' && path === '/api/infra/engines/current')
      return Promise.resolve(jsonResponse(overrides.currentEngine ?? CURRENT_ENGINE));
    if (method === 'PUT' && path === '/api/infra/config') {
      return Promise.resolve(
        jsonResponse({ message: 'Configuration saved', saved: true, envPath: '.env.generated', profiles: [] }),
      );
    }
    if (method === 'POST' && path === '/api/infra/restart') {
      return Promise.resolve(
        jsonResponse({ message: 'restarting', restarting: true, profiles: [], profilesToRemove: [], estimatedTime: 5 }),
      );
    }
    if (method === 'GET' && path === '/api/health/ready') {
      return Promise.resolve(jsonResponse({ status: 'ok', details: {} }));
    }
    if (method === 'GET' && path === '/api/infra/export-data') {
      return Promise.resolve(
        jsonResponse({ exportedAt: new Date(0).toISOString(), dataDbType: 'postgres', tables: {}, counts: {} }),
      );
    }
    if (method === 'POST' && path === '/api/infra/import-data') {
      return Promise.resolve(jsonResponse({ imported: true, counts: {} }));
    }
    return Promise.resolve(jsonResponse({ message: `unstubbed ${method} ${path}` }, 404));
  };
}

// ── DOM helpers ──────────────────────────────────────────────────────────────
// Existing field helpers use the shared form-group/toggle-row markup. The section refactor
// preserves these selectors and the explicit input IDs / accessible label references.

function fieldInput(container: HTMLElement, labelText: string): HTMLInputElement {
  const label = Array.from(container.querySelectorAll('.form-group > label')).find(l => l.textContent === labelText);
  if (!label) throw new Error(`no field labeled "${labelText}"`);
  const input = label.parentElement?.querySelector('input');
  if (!input) throw new Error(`no input in the "${labelText}" field`);
  return input as HTMLInputElement;
}

function toggleInput(container: HTMLElement, labelText: string): HTMLInputElement {
  const span = Array.from(container.querySelectorAll('.toggle-info > span')).find(s => s.textContent === labelText);
  if (!span) throw new Error(`no toggle labeled "${labelText}"`);
  const input = span.closest('.toggle-row')?.querySelector('input[type="checkbox"]');
  if (!input) throw new Error(`no checkbox for toggle "${labelText}"`);
  return input as HTMLInputElement;
}

// ── Harness bootstrap ────────────────────────────────────────────────────────

type RTL = typeof import('@testing-library/react');
type InfrastructureModule = typeof import('./Infrastructure.tsx');
type RoleModule = typeof import('../components/RoleProvider.tsx');
type ToastModule = typeof import('../components/Toast.tsx');

let rtl: RTL;
let Infrastructure: InfrastructureModule['Infrastructure'];
let RoleProvider: RoleModule['RoleProvider'];
let ToastProvider: ToastModule['ToastProvider'];
let installJsdomGlobals: typeof installJsdomGlobalsFn;
let queryClient: QueryClient | undefined;

before(async () => {
  ({ installJsdomGlobals } = await import('../test-helpers/jsdom.ts'));
  await installJsdomGlobals();
  installFetchStub();
  // The production same-origin plugin transfer uses XHR. Route the test-only XHR through
  // the existing HTTP fixtures so the existing one-POST and failure assertions still apply.
  class FixtureXHR {
    upload = { onprogress: null as ((event: { loaded: number; total: number; lengthComputable: boolean }) => void) | null };
    onload: (() => void) | null = null; onerror: (() => void) | null = null;
    onabort: (() => void) | null = null; ontimeout: (() => void) | null = null;
    status = 0; responseURL = ''; responseText = ''; headers = new Headers(); responseHeaders = new Headers();
    aborted = false; method = ''; url = '';
    open(method: string, url: string) { this.method = method; this.url = url; }
    setRequestHeader(key: string, value: string) { this.headers.set(key, value); }
    getResponseHeader(key: string) { return this.responseHeaders.get(key); }
    send(body: FormData) {
      this.upload.onprogress?.({loaded: 10, total: 20, lengthComputable: true});
      void fetch(this.url, {method: this.method, body, headers: this.headers}).then(async res => {
        if (this.aborted) return;
        this.status = res.status; this.responseURL = this.url; this.responseText = await res.text(); this.responseHeaders = res.headers;
        if (!this.aborted) { this.upload.onprogress?.({loaded: 20, total: 20, lengthComputable: true}); this.onload?.(); }
      }).catch(() => this.onerror?.());
    }
    abort() { this.aborted = true; this.onabort?.(); }
  }
  Object.defineProperty(globalThis, 'XMLHttpRequest', { value: FixtureXHR, configurable: true, writable: true });
  // Awaited, not just imported: catalogues are fetched now, so the import only starts the load and
  // the English copy these tests query by name renders as a raw key until it arrives.
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ RoleProvider } = await import('../components/RoleProvider.tsx'));
  ({ ToastProvider } = await import('../components/Toast.tsx'));
  ({ Infrastructure } = await import('./Infrastructure.tsx'));
});

afterEach(() => {
  rtl.cleanup();
  queryClient?.clear();
  queryClient = undefined;
  overrides = {};
  localStorage.removeItem('openwa_user_role');
  sessionStorage.removeItem('openwa_v2_browser_install_job');
});

function renderInfrastructure() {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  return rtl.render(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(RoleProvider, null, createElement(ToastProvider, null, createElement(Infrastructure))),
    ),
  );
}

// ── Smoke tests ──────────────────────────────────────────────────────────────

test('Infrastructure renders and the config form hydrates from /status and /config', async () => {
  const { screen, waitFor } = rtl;
  resetFetchCalls();
  const { container } = renderInfrastructure();

  await screen.findByRole('heading', { name: 'Database Configuration' });

  await waitFor(() => {
    // dbConfig.type comes ONLY from /status (the live-seed effect) — sqlite is the useState default,
    // so a checked Postgres radio here proves /status actually hydrated the form.
    const dbRadios = container.querySelectorAll('input[name="dbType"]');
    assert.equal((dbRadios[1] as HTMLInputElement).checked, true, 'expected the Postgres radio to be selected');

    // These fields are written ONLY by the saved-config hydrate effect (never by the /status
    // effect), so they pin /config hydration specifically, without the host/port race.
    assert.equal(fieldInput(container, 'Username').value, 'openwa_admin');
    assert.equal(fieldInput(container, 'Database Name').value, 'openwa_prod');
    assert.equal(fieldInput(container, 'Schema').value, 'appschema');
    assert.equal(fieldInput(container, 'Pool Size').value, '7');

    // Engine detail fields are also /config-only; headless flips the useState default (true) to
    // false, so a false checkbox proves hydration rather than an untouched default.
    assert.equal(toggleInput(container, 'Headless Mode').checked, false);
    assert.equal(fieldInput(container, 'Session Data Path').value, '/data/custom-sessions');
    assert.equal(fieldInput(container, 'Browser Arguments').value, '--headless=new --custom-flag');
  });
});

/**
 * Every toggle is a bare checkbox inside a `<label class="toggle-switch">` whose only other child is
 * the decorative slider span, so the wrapping label contributes no text: a screen reader announced
 * anonymous checkboxes on this page. The visible caption lives in a sibling `.toggle-info > span`,
 * which each checkbox now references with aria-labelledby.
 *
 * This proves the reference actually resolves to text in a real DOM. It covers only the four toggles
 * this fixture renders (SSL, built-in Redis and the rest sit behind other toggles); a11y-controls
 * covers the rest of them, and every other page, structurally.
 */
test('every rendered toggle exposes an accessible name from its visible caption', async () => {
  const { screen } = rtl;
  resetFetchCalls();
  const { container } = renderInfrastructure();
  await screen.findByRole('heading', { name: 'Database Configuration' });

  const toggles = Array.from(container.querySelectorAll('label.toggle-switch input[type="checkbox"]'));
  // Guards against a vacuous pass if the page ever stops rendering toggles under this fixture.
  assert.ok(toggles.length >= 4, `expected the open sections to render toggles, found ${toggles.length}`);

  const unnamed = toggles
    .map(input => {
      const id = input.getAttribute('aria-labelledby');
      const name = id ? (container.querySelector(`#${id}`)?.textContent ?? '').trim() : '';
      return { id, name };
    })
    .filter(t => !t.name)
    .map(t => t.id ?? '(no aria-labelledby)');

  // Named, not counted: a failure has to say WHICH toggle lost its caption.
  assert.deepEqual(unnamed, [], `toggles with no accessible name: ${unnamed.join(', ')}`);
});

test('editing a database field and saving PUTs the edited value in the request body', async () => {
  const { screen, waitFor, fireEvent } = rtl;
  resetFetchCalls();
  const { container } = renderInfrastructure();

  await screen.findByRole('heading', { name: 'Database Configuration' });
  // Wait for the postgres detail form (and its Host field) to actually be present before editing it.
  await waitFor(() => assert.equal(fieldInput(container, 'Username').value, 'openwa_admin'));

  const hostInput = fieldInput(container, 'Host');
  fireEvent.change(hostInput, { target: { value: 'edited-host.example.com' } });
  assert.equal(hostInput.value, 'edited-host.example.com');

  fireEvent.click(screen.getByRole('button', { name: 'Save Configuration' }));

  // The optimistic DOM value alone would pass even if the PUT body were wrong — assert the wire call.
  await waitFor(() => {
    const call = findFetchCall('PUT', '/api/infra/config');
    assert.ok(call, 'expected a PUT to /infra/config');
    const body = call!.body as { database?: { host?: string } };
    assert.equal(body.database?.host, 'edited-host.example.com');
  });
});

test('a successful save opens the restart modal', async () => {
  const { screen, waitFor, fireEvent, within } = rtl;
  resetFetchCalls();
  renderInfrastructure();

  await screen.findByRole('heading', { name: 'Database Configuration' });
  const saveButton = await screen.findByRole('button', { name: 'Save Configuration' });
  fireEvent.click(saveButton);

  await waitFor(() => {
    const call = findFetchCall('PUT', '/api/infra/config');
    assert.ok(call, 'expected the save to have PUT /infra/config');
  });

  const dialog = await screen.findByRole('dialog');
  within(dialog).getByText('Configuration saved');
  // The idle restart state offers both actions; the click-through (and its timer cleanup on
  // unmount) is covered by the last test in this file.
  within(dialog).getByRole('button', { name: 'Restart Now' });
  within(dialog).getByRole('button', { name: 'Restart Later' });
});

// ── The engine radio's seed source (#1082) ───────────────────────────────────
// ENGINES fixture order fixes the radio order: [0] whatsapp-web.js, [1] baileys.

function engineRadios(container: HTMLElement): HTMLInputElement[] {
  return Array.from(container.querySelectorAll('input[name="engineType"]'));
}

// Waits for the /config hydrate effect, which is the last of the two seeding effects to land. Uses a
// DATABASE field on purpose: the engine detail fields render only for whatsapp-web.js, so waiting on
// one of those would vanish the moment a test seeds the radio to baileys.
async function awaitConfigHydrated(container: HTMLElement): Promise<void> {
  await rtl.waitFor(() => assert.equal(fieldInput(container, 'Username').value, 'openwa_admin'));
}

test('the engine radio seeds from the saved engine even when nothing pins ENGINE_TYPE', async () => {
  const { screen, waitFor } = rtl;
  resetFetchCalls();
  // Running and saved disagree with no pin at all — the ordinary "saved but not restarted yet" state.
  // The running engine is stale here (the gateway resolves ENGINE_TYPE once at boot), so seeding from
  // it would show an engine nobody currently wants and write it back on the next save.
  overrides = { saved: SAVED_BAILEYS };
  const { container } = renderInfrastructure();

  await screen.findByRole('heading', { name: 'Database Configuration' });
  await awaitConfigHydrated(container);

  await waitFor(() =>
    assert.equal(engineRadios(container)[1].checked, true, 'expected the saved engine (baileys) to be selected'),
  );
});

test('saving after an unrestarted engine change does not write the running engine back', async () => {
  const { screen, waitFor, fireEvent } = rtl;
  resetFetchCalls();
  // No pin anywhere. The operator changed the engine earlier and has not restarted, so /engines/current
  // still reports the old one. Saving an unrelated field must not resurrect it over the saved choice.
  overrides = { saved: SAVED_BAILEYS };
  const { container } = renderInfrastructure();

  await screen.findByRole('heading', { name: 'Database Configuration' });
  await awaitConfigHydrated(container);

  fireEvent.click(screen.getByRole('button', { name: 'Save Configuration' }));

  await waitFor(() => {
    const call = findFetchCall('PUT', '/api/infra/config');
    assert.ok(call, 'expected a PUT to /infra/config');
    const body = call!.body as { engine?: { type?: string } };
    assert.equal(body.engine?.type, 'baileys');
  });
});

test('an operator selection wins over the seed and is what gets saved', async () => {
  const { screen, waitFor, fireEvent } = rtl;
  resetFetchCalls();
  const { container } = renderInfrastructure();

  await screen.findByRole('heading', { name: 'Database Configuration' });
  await awaitConfigHydrated(container);

  // Guards the #735 invariant through the seeding rewrite: whatever the seed chose, a click owns the
  // field afterwards and the payload must carry the click.
  fireEvent.click(engineRadios(container)[1]);
  fireEvent.click(screen.getByRole('button', { name: 'Save Configuration' }));

  await waitFor(() => {
    const call = findFetchCall('PUT', '/api/infra/config');
    assert.ok(call, 'expected a PUT to /infra/config');
    const body = call!.body as { engine?: { type?: string } };
    assert.equal(body.engine?.type, 'baileys');
  });
});

test('the pending-restart note survives a successful save', async () => {
  const { screen, waitFor, fireEvent } = rtl;
  resetFetchCalls();
  // Storage differs between running and saved: the exact "saved, awaiting restart" state the note
  // describes. It must still be readable AFTER a save — that is the operator who chose Restart Later.
  overrides = { saved: SAVED_STORAGE_DRIFT };
  const { container } = renderInfrastructure();

  await screen.findByRole('heading', { name: 'Database Configuration' });
  await awaitConfigHydrated(container);
  await screen.findByText(PENDING_RESTART_NOTE);

  fireEvent.click(screen.getByRole('button', { name: 'Save Configuration' }));
  await waitFor(() => assert.ok(findFetchCall('PUT', '/api/infra/config'), 'expected a PUT to /infra/config'));

  assert.ok(screen.queryByText(PENDING_RESTART_NOTE), 'the pending-restart note must not vanish once a save succeeds');
});

test('the engine radio seeds from the effective engine when ENGINE_TYPE is pinned', async () => {
  const { screen, waitFor } = rtl;
  resetFetchCalls();
  // Under a pin, /config reports the pinned (effective) engine — the value /status also reports —
  // so the stock fixtures (both whatsapp-web.js) model the honest pinned response. The radio must
  // show what actually runs, with the pin note explaining why a save here cannot change it (#1313).
  overrides = { status: PINNED_STATUS };
  const { container } = renderInfrastructure();

  await screen.findByRole('heading', { name: 'Database Configuration' });
  await awaitConfigHydrated(container);

  await waitFor(() =>
    assert.equal(
      engineRadios(container)[0].checked,
      true,
      'expected the pinned engine (whatsapp-web.js) to be selected',
    ),
  );
  assert.ok(
    screen.getByText(/Pinned by the environment variable ENGINE_TYPE/, { exact: false }),
    'the pin note must explain why the radio cannot take effect',
  );
});

test('saving while ENGINE_TYPE is pinned omits engine.type so the stored choice survives', async () => {
  const { screen, waitFor, fireEvent } = rtl;
  resetFetchCalls();
  // The stored ENGINE_TYPE in data/.env.generated is invisible to the dashboard while the pin
  // holds (/config reports the effective engine). The operator never touched the radio here, so
  // the payload must OMIT type: sending the pinned seed would bake the pin over the stored choice,
  // and unsetting the variable later could not restore it (#1082).
  overrides = { status: PINNED_STATUS };
  const { container } = renderInfrastructure();

  await screen.findByRole('heading', { name: 'Database Configuration' });
  await awaitConfigHydrated(container);

  fireEvent.click(screen.getByRole('button', { name: 'Save Configuration' }));

  await waitFor(() => {
    const call = findFetchCall('PUT', '/api/infra/config');
    assert.ok(call, 'expected a PUT to /infra/config');
    const body = call!.body as { engine?: { type?: string } };
    assert.equal(body.engine?.type, undefined, 'an untouched pinned seed must not be persisted');
  });
});

test('an operator engine pick under a pin is deliberate and still saved', async () => {
  const { screen, waitFor, fireEvent } = rtl;
  resetFetchCalls();
  // The pin note says dashboard changes won't APPLY until the variable is unset — it does not say
  // the choice cannot be stored. Clicking a radio is an explicit selection (engineTouched), so it
  // must reach the payload and replace the stored intent for the post-unpin boot.
  overrides = { status: PINNED_STATUS };
  const { container } = renderInfrastructure();

  await screen.findByRole('heading', { name: 'Database Configuration' });
  await awaitConfigHydrated(container);

  fireEvent.click(engineRadios(container)[1]);
  fireEvent.click(screen.getByRole('button', { name: 'Save Configuration' }));

  await waitFor(() => {
    const call = findFetchCall('PUT', '/api/infra/config');
    assert.ok(call, 'expected a PUT to /infra/config');
    const body = call!.body as { engine?: { type?: string } };
    assert.equal(body.engine?.type, 'baileys');
  });
});

// ── Restart-flow timer cleanup on unmount ────────────────────────────────────

test('unmounting mid-restart cancels the health poll and countdown timers', { timeout: 10_000 }, async () => {
  const { screen, waitFor, fireEvent, within } = rtl;
  resetFetchCalls();
  const { unmount } = renderInfrastructure();

  await screen.findByRole('heading', { name: 'Database Configuration' });
  fireEvent.click(screen.getByRole('button', { name: 'Save Configuration' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Restart Now' }));

  // The restart POST resolving is what arms the 3s health-poll timeout chain and the 1s countdown
  // interval in useRestartFlow.
  await waitFor(() => assert.ok(findFetchCall('POST', '/api/infra/restart'), 'expected the restart POST'));

  // Unmount, then outwait the first health poll (fires at 3s): a leaked chain would call
  // /api/health/ready here. Real timers only — mixing fake timers in after the flow has armed
  // would leave the pre-armed real handles un-clearable by the mocked clearTimeout.
  unmount();
  resetFetchCalls();
  await new Promise(resolve => setTimeout(resolve, 4000));

  assert.equal(findFetchCall('GET', '/api/health/ready'), undefined);
});

// ── Phase 4 browser runtime integration ─────────────────────────────────────

test('browser selection is hydrated from config and driver list comes from the registry API', async () => {
  const { screen, waitFor } = rtl;
  resetFetchCalls();
  const { container } = renderInfrastructure();
  await screen.findByText('Browser Runtime');
  await waitFor(() => {
    const selector = container.querySelector('#infra-browser-type') as HTMLSelectElement;
    assert.ok(selector);
    assert.equal(selector.value, 'brave');
    assert.equal(selector.options.length, 2);
    assert.equal(fieldInput(container, 'Executable path (backend host)').value, '/opt/brave/brave');
    assert.equal(fieldInput(container, 'Profile base path (backend host)').value, './data/brave-profiles');
  });
  assert.ok(findFetchCall('GET', '/api/infra/browsers'));
});

test('unrelated save does not add browser overrides to the PUT body', async () => {
  const { screen, waitFor, fireEvent } = rtl;
  resetFetchCalls();
  const { container } = renderInfrastructure();
  await screen.findByText('Browser Runtime');
  await awaitConfigHydrated(container);
  fireEvent.click(screen.getByRole('button', { name: 'Save Configuration' }));
  await waitFor(() => assert.ok(findFetchCall('PUT', '/api/infra/config')));
  const payload = findFetchCall('PUT', '/api/infra/config')!.body as { engine: Record<string, unknown> };
  for (const key of ['browserType', 'browserExecutablePath', 'browserProfileBasePath']) {
    assert.ok(!Object.hasOwn(payload.engine, key), `${key} was silently persisted`);
  }
  assert.equal(findFetchCall('POST', '/api/infra/browsers/validate'), undefined);
});

test('switching drivers clears the old executable, validates and saves only edited browser fields', async () => {
  localStorage.setItem('openwa_user_role', 'admin');
  const { screen, waitFor, fireEvent, within } = rtl;
  resetFetchCalls();
  const { container } = renderInfrastructure();
  await screen.findByText('Browser Runtime');
  await awaitConfigHydrated(container);
  await waitFor(() => assert.equal((container.querySelector('#infra-browser-type') as HTMLSelectElement).value, 'brave'));

  await waitFor(() => assert.equal((screen.getByLabelText('Browser driver') as HTMLSelectElement).disabled, false));
  fireEvent.change(screen.getByLabelText('Browser driver'), { target: { value: 'chromium' } });
  assert.equal(fieldInput(container, 'Executable path (backend host)').value, '', 'vendor change should clear Brave executable');
  fireEvent.change(fieldInput(container, 'Profile base path (backend host)'),
    { target: { value: './data/chromium-profiles' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save Configuration' }));

  await waitFor(() => assert.ok(findFetchCall('PUT', '/api/infra/config')));
  assert.deepEqual(findFetchCall('POST', '/api/infra/browsers/validate')?.body, {
    type: 'chromium', profileBasePath: './data/chromium-profiles',
  });
  const payload = findFetchCall('PUT', '/api/infra/config')?.body as { engine: Record<string, unknown> };
  assert.equal(payload.engine.browserType, 'chromium');
  assert.equal(payload.engine.browserExecutablePath, '');
  assert.equal(payload.engine.browserProfileBasePath, './data/chromium-profiles');
  const modal = await screen.findByRole('dialog');
  await waitFor(() => {
    assert.ok(within(modal).getByRole('button', { name: 'Restart Later' }));
    assert.equal(within(modal).queryByRole('button', { name: 'Restart Now' }), null);
  });
  assert.ok(within(modal).getByText(/Browser activation is not safe/));
  assert.equal(findFetchCall('POST', '/api/infra/restart'), undefined);
});

test('an unsuccessful filesystem preflight prevents the config PUT', async () => {
  localStorage.setItem('openwa_user_role', 'admin');
  const { screen, waitFor, fireEvent } = rtl;
  resetFetchCalls();
  overrides = { browserProbe: { type: 'chromium', available: false, check: 'filesystem-only', reason: 'Executable missing' } };
  const { container } = renderInfrastructure();
  await screen.findByText('Browser Runtime');
  await awaitConfigHydrated(container);
  await waitFor(() => assert.equal((screen.getByLabelText('Browser driver') as HTMLSelectElement).disabled, false));
  fireEvent.change(screen.getByLabelText('Browser driver'), { target: { value: 'chromium' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save Configuration' }));
  await waitFor(() => assert.ok(findFetchCall('POST', '/api/infra/browsers/validate')));
  assert.equal(findFetchCall('PUT', '/api/infra/config'), undefined);
});

test('plugin overrides and pinned browser settings prevent edits without blocking unrelated saves', async () => {
  const { screen, waitFor, fireEvent } = rtl;
  resetFetchCalls();
  overrides = { browsers: { ...BROWSER_INVENTORY, selection: {
    ...BROWSER_INVENTORY.selection, blockedByPluginOverride: true,
    envPinned: ['BROWSER_TYPE'],
  } } };
  const { container } = renderInfrastructure();
  await screen.findByText('Browser Runtime');
  await waitFor(() => assert.equal((container.querySelector('#infra-browser-type') as HTMLSelectElement).disabled, true));
  assert.equal(fieldInput(container, 'Executable path (backend host)').disabled, true);
  fireEvent.click(screen.getByRole('button', { name: 'Save Configuration' }));
  await waitFor(() => assert.ok(findFetchCall('PUT', '/api/infra/config')));
  assert.equal(findFetchCall('POST', '/api/infra/browsers/validate'), undefined);
});

test('a pending browser restart blocks the existing one-click restart even on unrelated saves', async () => {
  const { screen, waitFor, fireEvent, within } = rtl;
  resetFetchCalls();
  overrides = { browsers: { ...BROWSER_INVENTORY, selection: {
    ...BROWSER_INVENTORY.selection, pendingRestart: true,
    configured: { type: 'chromium', executablePath: '', profileBasePath: './data/chromium-profiles' },
  } } };
  renderInfrastructure();
  await screen.findByText('Browser Runtime');
  await waitFor(() => assert.ok(screen.getByText(/saved browser settings differ/)));
  fireEvent.click(screen.getByRole('button', { name: 'Save Configuration' }));
  const modal = await screen.findByRole('dialog');
  assert.ok(within(modal).getByRole('button', { name: 'Restart Later' }));
  assert.equal(within(modal).queryByRole('button', { name: 'Restart Now' }), null);
});

test('old backend without browser endpoints still allows saving non-browser settings', async () => {
  const { screen, waitFor, fireEvent } = rtl;
  resetFetchCalls();
  overrides = { browsersError: true };
  const { container } = renderInfrastructure();
  await screen.findByText('Browser Runtime');
  await waitFor(() => assert.match(screen.getByTestId('browser-runtime').textContent ?? '', /Host browser management is unavailable/));
  assert.equal((container.querySelector('#infra-browser-type') as HTMLSelectElement | null)?.disabled, undefined);
  fireEvent.click(screen.getByRole('button', { name: 'Save Configuration' }));
  await waitFor(() => assert.ok(findFetchCall('PUT', '/api/infra/config')));
});

// Phase 10: selecting a file is local; the server owns all installation work.
test('browser installation is an independent admin panel with advanced controls collapsed', async () => {
  localStorage.setItem('openwa_user_role', 'admin');
  overrides.pluginCapabilities = PLUGIN_CAPABILITIES;
  const { container } = renderInfrastructure();
  const panel = await rtl.screen.findByTestId('browser-plugin-manager');
  await rtl.waitFor(() => assert.ok(panel.querySelector('#browser-plugin-bundle')));
  assert.equal(panel.parentElement, container.querySelector('.infra-sections'));
  assert.equal(container.querySelectorAll('#browser-plugins').length, 1);
  assert.equal((panel.querySelector('#browser-plugin-advanced') as HTMLDetailsElement).open, false);
  const input = panel.querySelector('#browser-plugin-bundle') as HTMLInputElement;
  assert.equal(input.hidden, true);
  assert.equal(input.disabled, false);
  const upload = rtl.within(panel).getByRole('button', { name: 'Upload ZIP' }) as HTMLButtonElement;
  assert.equal(upload.disabled, false);
  let clicks = 0;
  input.click = () => { clicks += 1; };
  rtl.fireEvent.click(upload);
  assert.equal(clicks, 1, 'the visible upload button opens the native file input');
  await rtl.waitFor(() => assert.match(panel.querySelector('[data-testid="browser-current"]')!.textContent!, /Brave/));
  assert.equal((panel.querySelector('.browser-plugin-primary') as HTMLButtonElement).disabled, true);
});

test('signed ZIP uses one upload and blocked terminal result never triggers prepare or verify', async () => {
  localStorage.setItem('openwa_user_role', 'admin');
  overrides.pluginCapabilities = PLUGIN_CAPABILITIES;
  overrides.pluginJob = { ...PLUGIN_JOB, state: 'blocked', revision: 2, progressPercent: 100, terminal: true,
    artifactPublished: true, activationReady: false, readiness: { hostRunnable: true, declaredProxyMode: 'none',
      verifiedNetworkSupport: 'unknown', nativeProbe: 'not-run', blockers: ['V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED'] } };
  resetFetchCalls(); renderInfrastructure();
  const panel = await rtl.screen.findByTestId('browser-plugin-manager');
  const input = panel.querySelector('#browser-plugin-bundle') as HTMLInputElement;
  rtl.fireEvent.change(input, { target: { files: [new File(['ZIP fixture'], 'test-browser.zip')] } });
  const button = rtl.within(panel).getByRole('button', { name: 'Install' }) as HTMLButtonElement;
  await rtl.waitFor(() => assert.equal(button.disabled, false));
  assert.equal(findFetchCall('POST', '/api/infra/browsers/plugins/install'), undefined);
  rtl.fireEvent.click(button);
  await rtl.within(panel).findByText(/Installation finished; activation is blocked/);
  assert.ok(rtl.within(panel).getByText('V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED'));
  const writes = fetchCalls.filter(c => c.method === 'POST' && c.path.includes('/infra/browsers/'));
  assert.deepEqual(writes.map(c => c.path), ['/api/infra/browsers/plugins/install']);
  assert.ok((writes[0].body as FormData).get('file') instanceof File);
});

test('unknown publisher is refused without an automatic enrollment request', async () => {
  localStorage.setItem('openwa_user_role', 'admin');
  overrides.pluginCapabilities = PLUGIN_CAPABILITIES;
  overrides.unknownPublisher = true;
  resetFetchCalls(); renderInfrastructure();
  const panel = await rtl.screen.findByTestId('browser-plugin-manager');
  rtl.fireEvent.change(panel.querySelector('#browser-plugin-bundle')!, { target: { files: [new File(['ZIP fixture'], 'unknown.zip')] } });
  const button = rtl.within(panel).getByRole('button', { name: 'Install' }) as HTMLButtonElement;
  await rtl.waitFor(() => assert.equal(button.disabled, false));
  rtl.fireEvent.click(button);
  await rtl.within(panel).findByText(/PUBLISHER_NOT_TRUSTED/);
  assert.deepEqual(fetchCalls.filter(c => c.method === 'POST' && c.path.includes('/infra/browsers/')).map(c => c.path), ['/api/infra/browsers/plugins/install']);
});

const MEDIA_SETTINGS: NonNullable<SavedConfig['media']> = {
  downloadEnabled: true, onDemand: false, maxBytes: 52428800, timeoutMs: 30000, concurrency: 4,
  archiveEnabled: false, archiveOutbound: false, archiveMaxBytes: 26214400, retentionDays: 0,
  pendingRestart: false, pinned: ['concurrency'],
};

test('admin saves only edited media settings and confirms destructive retention changes', async () => {
  localStorage.setItem('openwa_user_role', 'admin');
  overrides.saved = { ...SAVED_CONFIG, media: MEDIA_SETTINGS };
  resetFetchCalls();
  const { container } = renderInfrastructure();
  await awaitConfigHydrated(container);
  const input = (key: string) => container.querySelector<HTMLInputElement>('#media-' + key)!;
  assert.equal(input('concurrency').disabled, true);
  assert.equal(input('archiveOutbound').disabled, true);
  assert.equal(input('timeoutMs').value, '30');
  assert.equal(input('maxBytes').value, '50');
  rtl.fireEvent.click(input('onDemand'));
  rtl.fireEvent.click(input('archiveEnabled'));
  rtl.fireEvent.click(input('archiveOutbound'));
  rtl.fireEvent.change(input('timeoutMs'), { target: { value: '60' } });
  rtl.fireEvent.change(input('archiveMaxBytes'), { target: { value: '50' } });
  rtl.fireEvent.change(input('retentionDays'), { target: { value: '90' } });
  const save = rtl.screen.getByRole('button', { name: 'Save Configuration' });
  rtl.fireEvent.click(save);
  await rtl.waitFor(() => assert.equal((save as HTMLButtonElement).disabled, false));
  assert.equal(findFetchCall('PUT', '/api/infra/config'), undefined);
  rtl.fireEvent.click(container.querySelector('.media-confirm input')!);
  rtl.fireEvent.click(save);
  await rtl.waitFor(() => {
    const body = findFetchCall('PUT', '/api/infra/config')?.body as { media?: unknown };
    assert.deepEqual(body?.media, {
      onDemand: true, archiveEnabled: true, archiveOutbound: true, archiveMaxBytes: 52428800,
      timeoutMs: 60000, retentionDays: 90, acknowledgeRetentionReduction: true,
    });
  });
});

test('browser plugin panel is not available to non-admin users', async () => {
  overrides.saved = { ...SAVED_CONFIG, media: MEDIA_SETTINGS };
  localStorage.setItem('openwa_user_role', 'viewer');
  overrides.pluginCapabilities = PLUGIN_CAPABILITIES;
  resetFetchCalls();
  const { container } = renderInfrastructure();
  await rtl.screen.findByRole('heading', { name: 'Database Configuration' });
  assert.equal(container.querySelector('#browser-plugins'), null);
  assert.equal(container.querySelector('#infra-media'), null);
  assert.equal(findFetchCall('GET', '/api/infra/browsers/plugins/capabilities'), undefined);
});

test('automatic installation does not depend on preview support', async () => {
  localStorage.setItem('openwa_user_role', 'admin');
  overrides.pluginCapabilities = { ...PLUGIN_CAPABILITIES, installPreviewEnabled: false };
  const { container } = renderInfrastructure();
  const input = await rtl.waitFor(() => { const element = container.querySelector('#browser-plugin-bundle') as HTMLInputElement; assert.ok(element && !element.disabled); return element; });
  resetFetchCalls();
  rtl.fireEvent.change(input, { target: { files: [new File(['ZIP fixture'], 'test.zip')] } });
  await rtl.waitFor(() => assert.equal((container.querySelector('.browser-plugin-primary') as HTMLButtonElement).disabled, false));
  assert.equal(findFetchCall('POST', '/api/infra/browsers/plugins/install/preview'), undefined);
  assert.equal(findFetchCall('POST', '/api/infra/browsers/plugins/install'), undefined);
});

test('server-disabled upload permits local selection but never sends the file', async () => {
  localStorage.setItem('openwa_user_role', 'admin');
  overrides.pluginCapabilities = { ...PLUGIN_CAPABILITIES, unifiedUploadEnabled: false, unifiedUploadPlatformBlocker: 'UPLOAD_SPOOL_WINDOWS_ACL_NOT_CERTIFIED', installPreviewEnabled: false };
  const { container } = renderInfrastructure();
  const input = await rtl.waitFor(() => {
    const element = container.querySelector('#browser-plugin-bundle') as HTMLInputElement;
    assert.ok(element && !element.disabled); return element;
  });
  resetFetchCalls();
  rtl.fireEvent.change(input, { target: { files: [new File(['ZIP fixture'], 'test.zip')] } });
  assert.ok((container.querySelector('.browser-plugin-primary') as HTMLButtonElement).disabled);
  await rtl.waitFor(() => assert.match(container.querySelector('#browser-plugin-upload-status')!.textContent!, /UPLOAD_SPOOL_WINDOWS_ACL_NOT_CERTIFIED/));
  assert.equal(findFetchCall('POST', '/api/infra/browsers/plugins/install/preview'), undefined);
  assert.equal(findFetchCall('POST', '/api/infra/browsers/plugins/install'), undefined);
  assert.equal(container.querySelector('.browser-plugin-job-card'), null);
});


// Presentation refactor regressions: section boundaries and running-vs-draft status.
test('configuration sections are named regions and keep their controls mounted', async () => {
  const { container } = renderInfrastructure();
  await rtl.screen.findByRole('heading', { name: 'Database Configuration' });
  await awaitConfigHydrated(container);
  for (const id of ['database', 'storage', 'redis', 'engine']) {
    const section = container.querySelector(`#infra-${id}`);
    assert.ok(section, `missing ${id} section`);
    assert.equal(section.tagName, 'SECTION');
    assert.equal(section.closest('.infra-sections'), container.querySelector('.infra-sections'));
    const heading = section.querySelector('h2');
    assert.ok(heading);
    assert.ok(heading.textContent?.trim());
    assert.equal(section.getAttribute('aria-labelledby'), heading.id);
  }
  assert.equal(container.querySelectorAll('input[name="dbType"]').length, 2);
  assert.equal(engineRadios(container).length, 2);
  assert.equal(rtl.screen.getAllByRole('button', { name: 'Save Configuration' }).length, 1);
});

test('editing database, Redis, storage and engine choices does not change running badges', async () => {
  const { container } = renderInfrastructure();
  await rtl.screen.findByRole('heading', { name: 'Database Configuration' });
  await awaitConfigHydrated(container);
  await rtl.waitFor(() => assert.equal(engineRadios(container).length, 2));
  const badge = (id: string) => {
    const node = container.querySelector(`#infra-${id} .status-indicator`);
    assert.ok(node, `missing ${id} running badge`);
    return node.textContent?.trim();
  };
  const initial = ['database', 'redis', 'storage', 'engine'].map(badge);
  assert.match(initial[0] ?? '', /PostgreSQL/);
  assert.equal(initial[2], 'Local');
  assert.equal(initial[3], 'whatsapp-web.js');
  rtl.fireEvent.click(container.querySelector('input[name="dbType"]')!);
  rtl.fireEvent.click(container.querySelector('input[aria-labelledby="toggle-redis-enable"]')!);
  rtl.fireEvent.click(container.querySelectorAll('input[name="storageType"]')[1]);
  rtl.fireEvent.click(engineRadios(container)[1]);
  assert.deepEqual(['database', 'redis', 'storage', 'engine'].map(badge), initial);
});

test('running database disconnect and disabled Redis receive different status treatments', async () => {
  overrides = { status: { ...INFRA_STATUS, database: { ...INFRA_STATUS.database, connected: false } } };
  const { container } = renderInfrastructure();
  await rtl.screen.findByRole('heading', { name: 'Database Configuration' });
  assert.ok(container.querySelector('#infra-database .status-indicator.disconnected'));
  assert.ok(container.querySelector('#infra-redis .status-indicator.neutral'));
});

// DOM order follows the two-column grid's reading and keyboard order.
test('admin infrastructure panels stack storage and Redis beside database, then pair engine and browsers', async () => {
  localStorage.setItem('openwa_user_role', 'admin');
  overrides.pluginCapabilities = PLUGIN_CAPABILITIES;
  const { container } = renderInfrastructure();
  await rtl.screen.findByTestId('browser-plugin-manager');
  const grid = container.querySelector('.infra-sections');
  assert.ok(grid);
  assert.deepEqual(Array.from(grid.querySelectorAll(':scope > section, :scope > .infra-services > section'), panel => panel.id), [
    'infra-database', 'infra-storage', 'infra-redis', 'infra-engine', 'browser-plugins',
  ]);
  assert.equal(grid.querySelector('#infra-storage')?.nextElementSibling?.id, 'infra-redis');
  assert.equal(grid.querySelector('#infra-engine')?.nextElementSibling?.id, 'browser-plugins');
  assert.equal(grid.nextElementSibling?.id, 'infra-logs');
  assert.equal(grid.nextElementSibling?.nextElementSibling?.id, 'infra-save');
  const links = container.querySelectorAll('.infra-links a');
  assert.deepEqual(Array.from(links, link => link.getAttribute('href')), [
    '#infra-database', '#infra-storage', '#infra-redis', '#infra-engine', '#browser-plugins', '#infra-logs',
  ]);
  for (const link of links) assert.ok(container.querySelector(link.getAttribute('href')!));
});


test('operational logging is admin-only, collapsed by default, and independent of infrastructure configuration', async () => {
  localStorage.setItem('openwa_user_role', 'admin');
  overrides.pluginCapabilities = PLUGIN_CAPABILITIES;
  resetFetchCalls();
  const { container } = renderInfrastructure();
  const open = await rtl.screen.findByRole('button', { name: 'Open logging console' });
  assert.equal(open.getAttribute('aria-expanded'), 'false');
  const section = container.querySelector('.infra-operational-logs');
  assert.ok(section);
  assert.notEqual(section.parentElement, container.querySelector('.infra-sections'), 'logging spans the page, not a grid track');
  assert.equal(fetchCalls.some(call => call.path.startsWith('/api/infra/logs')), false);
  rtl.fireEvent.click(open);
  await rtl.screen.findByText(/Newest matching sample/);
  assert.ok(rtl.screen.getByText(/Partial evidence/));
  assert.ok(rtl.screen.getByText('83 ms'));
  assert.ok(findFetchCall('GET', '/api/infra/logs/status'));
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Explorer' }));
  await rtl.screen.findByText('engine.browser.death_observed');
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'session-one' }));
  await rtl.waitFor(() => assert.ok(findFetchCall('GET', '/api/infra/logs?range=24h&limit=50&sessionId=session-one')));
  assert.equal(findFetchCall('PUT', '/api/infra/config'), undefined);
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Collapse' }));
  assert.equal(section.querySelector('.oplog-panel'), null);
});

test('non-admin Infrastructure rendering never mounts the operational logging console', async () => {
  localStorage.setItem('openwa_user_role', 'operator');
  resetFetchCalls();
  const { container } = renderInfrastructure();
  await rtl.screen.findByRole('heading', { name: 'Database Configuration' });
  assert.equal(container.querySelector('.infra-operational-logs'), null);
  assert.equal(fetchCalls.some(call => call.path.startsWith('/api/infra/logs')), false);
});


test('leaving the live logging view aborts the authenticated stream', async () => {
  localStorage.setItem('openwa_user_role', 'admin');
  overrides.pluginCapabilities = PLUGIN_CAPABILITIES;
  loggingStreamSignal = undefined;
  renderInfrastructure();
  rtl.fireEvent.click(await rtl.screen.findByRole('button', { name: 'Open logging console' }));
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Live' }));
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Start live feed' }));
  await rtl.screen.findByText('Connected — indexed best effort');
  const signal = readLoggingStreamSignal();
  assert.ok(signal && !signal.aborted);
  rtl.fireEvent.click(rtl.screen.getByRole('button', { name: 'Explorer' }));
  assert.equal(signal.aborted, true);
});


test('Phase 7 displays transfer progress separately from the durable job and submits only one POST', async () => {
  localStorage.setItem('openwa_user_role', 'admin');
  let release!: () => void;
  overrides = {pluginCapabilities: PLUGIN_CAPABILITIES, uploadResponseGate: new Promise<void>(resolve => {release = resolve;})};
  resetFetchCalls(); renderInfrastructure();
  const panel = await rtl.screen.findByTestId('browser-plugin-manager');
  rtl.fireEvent.change(panel.querySelector('#browser-plugin-bundle')!, {target: {files: [new File(['ZIP fixture'], 'upload.zip')]}});
  const button = rtl.within(panel).getByRole('button', {name: 'Install'}) as HTMLButtonElement;
  await rtl.waitFor(() => assert.equal(button.disabled, false));
  rtl.fireEvent.click(button);
  try {
    await rtl.waitFor(() => { const bar = panel.querySelector('.browser-plugin-upload-progress progress') as HTMLProgressElement; assert.ok(bar); assert.equal(bar.value, 10); assert.equal(bar.max, 20); assert.match(panel.querySelector('.browser-progress-label')!.textContent!, /50%/); });
    assert.equal(panel.querySelector('.browser-plugin-job-card'), null);
  } finally { release(); }
  await rtl.waitFor(() => assert.ok(panel.querySelector('.browser-plugin-job-card')));
  assert.equal(fetchCalls.filter(c => c.method === 'POST' && c.path === '/api/infra/browsers/plugins/install').length, 1);
});

test('Phase 7 recheck is read-only and cannot activate an installed blocked release', async () => {
  localStorage.setItem('openwa_user_role', 'admin');
  overrides = {installedPlugin: true, pluginCapabilities: {...PLUGIN_CAPABILITIES, v3Runtime: {platform: 'linux', architecture: 'x64', cgroupMount: 'read-only', productionLauncherAvailable: false, protectedCdpRelayAvailable: false, proxyEgressCertified: false, compatibilityProbeAvailable: false, blockers: ['V3_NATIVE_SUPERVISOR_NOT_INTEGRATED']}}};
  resetFetchCalls(); renderInfrastructure();
  const panel = await rtl.screen.findByTestId('browser-plugin-manager');
  (panel.querySelector('#browser-plugin-advanced') as HTMLDetailsElement).open = true;
  rtl.fireEvent.click(await rtl.within(panel).findByRole('button', {name: 'Manage'}));
  const button = await rtl.within(panel).findByRole('button', {name: 'Recheck signed V3 artifact'});
  await rtl.waitFor(() => assert.equal((button as HTMLButtonElement).disabled, false));
  rtl.fireEvent.click(button);
  await rtl.within(panel).findByText('Static recheck result');
  assert.ok(rtl.within(panel).getByText('V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED'));
  const calls = fetchCalls.filter(c => c.method === 'POST' && c.path.includes('/infra/browsers/'));
  assert.deepEqual(calls, [{method: 'POST', path: '/api/infra/browsers/plugins/test-browser/versions/1.0.0/recheck', body: {artifactSha256: 'a'.repeat(64)}}]);
});


test('installed but blocked browser can be selected for inspection without activating it', async () => {
  localStorage.setItem('openwa_user_role', 'admin');
  overrides = { installedPlugin: true, installedReady: false, pluginCapabilities: { ...PLUGIN_CAPABILITIES,
    versionedActivationEnabled: false, activationPreviewEnabled: true } };
  resetFetchCalls(); renderInfrastructure();
  const panel = await rtl.screen.findByTestId('browser-plugin-manager');
  const radio = await rtl.within(panel).findByRole('radio', { name: /Test Browser/ }) as HTMLInputElement;
  await rtl.waitFor(() => assert.equal(radio.disabled, false));
  rtl.fireEvent.click(radio);
  assert.equal(radio.checked, true);
  await rtl.waitFor(() => assert.match(panel.querySelector('.browser-selection-findings')?.textContent ?? '',
    /V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED/));
  assert.equal((rtl.within(panel).getByRole('button', { name: 'Save browser' }) as HTMLButtonElement).disabled, true);
  assert.match(panel.querySelector('[data-testid="browser-current"]')!.textContent!, /Brave/);
  assert.equal(findFetchCall('POST', '/api/infra/browsers/activate'), undefined);
});

test('compatible installed release selection is local and Save submits exactly one activation request', async () => {
  localStorage.setItem('openwa_user_role', 'admin');
  overrides = { installedPlugin: true, installedReady: true, pluginCapabilities: { ...PLUGIN_CAPABILITIES,
    versionedActivationEnabled: true, activationPreviewEnabled: true } };
  resetFetchCalls(); renderInfrastructure();
  const panel = await rtl.screen.findByTestId('browser-plugin-manager');
  const save = await rtl.within(panel).findByRole('button', { name: 'Save browser' }) as HTMLButtonElement;
  assert.equal(save.disabled, true);
  const radio = await rtl.within(panel).findByRole('radio', { name: /Test Browser/ }) as HTMLInputElement;
  await rtl.waitFor(() => assert.equal(radio.disabled, false));
  rtl.fireEvent.click(radio);
  const confirm = await rtl.within(panel).findByRole('checkbox', { name: /I confirm single-node maintenance/ });
  assert.equal(save.disabled, true);
  assert.equal(findFetchCall('POST', '/api/infra/browsers/activate'), undefined);
  rtl.fireEvent.click(confirm);
  await rtl.waitFor(() => assert.equal(save.disabled, false));
  rtl.fireEvent.click(save);
  await rtl.waitFor(() => assert.ok(findFetchCall('POST', '/api/infra/browsers/activate')));
  assert.deepEqual(fetchCalls.filter(c => c.method === 'POST' && c.path.includes('/infra/browsers/')), [{
    method: 'POST', path: '/api/infra/browsers/activate', body: { origin: 'installed-package', providerId: 'test-browser',
      version: '1.0.0', artifactSha256: 'a'.repeat(64), mode: 'fresh', singleNodeConfirmed: true, acknowledgeFeatureWarnings: true },
  }]);
  assert.equal(findFetchCall('PUT', '/api/infra/config'), undefined);
});


test('a pending tracked job does not hide or disable the local ZIP picker, but prevents a second install', async () => {
  localStorage.setItem('openwa_user_role', 'admin');
  sessionStorage.setItem('openwa_v2_browser_install_job', PLUGIN_JOB.id);
  overrides.pluginCapabilities = PLUGIN_CAPABILITIES;
  resetFetchCalls(); renderInfrastructure();
  const panel = await rtl.screen.findByTestId('browser-plugin-manager');
  await rtl.waitFor(() => assert.ok(panel.querySelector('.browser-plugin-job-card')));
  const upload = rtl.within(panel).getByRole('button', {name: 'Upload ZIP'}) as HTMLButtonElement;
  assert.equal(upload.disabled, false);
  rtl.fireEvent.change(panel.querySelector('#browser-plugin-bundle')!, {target: {files: [new File(['ZIP fixture'], 'next.zip')]}});
  assert.equal((panel.querySelector('.browser-plugin-primary') as HTMLButtonElement).disabled, true);
  assert.equal(findFetchCall('POST', '/api/infra/browsers/plugins/install'), undefined);
});

test('a ready installed browser appears after the job publishes it, without a page reload or automatic activation', async () => {
  localStorage.setItem('openwa_user_role', 'admin');
  let release!: () => void;
  overrides = {pluginCapabilities: {...PLUGIN_CAPABILITIES, versionedActivationEnabled: true, activationPreviewEnabled: true},
    uploadResponseGate: new Promise<void>(resolve => { release = resolve; })};
  resetFetchCalls(); renderInfrastructure();
  const panel = await rtl.screen.findByTestId('browser-plugin-manager');
  await rtl.waitFor(() => assert.ok(rtl.within(panel).getByRole('radio', {name: /Brave/})));
  assert.equal(rtl.within(panel).queryByRole('radio', {name: /Test Browser/}), null);
  rtl.fireEvent.change(panel.querySelector('#browser-plugin-bundle')!, {target: {files: [new File(['ZIP fixture'], 'browser.zip')]}});
  const install = rtl.within(panel).getByRole('button', {name: 'Install'}) as HTMLButtonElement;
  await rtl.waitFor(() => assert.equal(install.disabled, false));
  rtl.fireEvent.click(install);
  try {
    overrides.installedPlugin = true;
    overrides.installedReady = true;
    overrides.pluginJob = {...PLUGIN_JOB, state: 'ready', revision: 2, progressPercent: 100, terminal: true, artifactPublished: true, activationReady: true};
  } finally { release(); }
  const radio = await rtl.within(panel).findByRole('radio', {name: /Test Browser/}) as HTMLInputElement;
  await rtl.waitFor(() => assert.equal(radio.disabled, false));
  assert.equal(radio.checked, false);
  assert.match(panel.querySelector('[data-testid="browser-current"]')!.textContent!, /Brave/);
  rtl.fireEvent.click(radio);
  assert.equal(radio.checked, true);
  assert.equal(findFetchCall('POST', '/api/infra/browsers/activate'), undefined);
});


test('a backend-confirmed missing tracked job unlocks Install without deleting server data', async () => {
  localStorage.setItem('openwa_user_role', 'admin');
  sessionStorage.setItem('openwa_v2_browser_install_job', PLUGIN_JOB.id);
  overrides = { pluginCapabilities: PLUGIN_CAPABILITIES, pluginJobError: { status: 404, code: 'JOB_NOT_FOUND' } };
  resetFetchCalls(); renderInfrastructure();
  const panel = await rtl.screen.findByTestId('browser-plugin-manager');
  rtl.fireEvent.change(panel.querySelector('#browser-plugin-bundle')!, {target: {files: [new File(['ZIP fixture'], 'next.zip')]}});
  await rtl.waitFor(() => {
    assert.equal(sessionStorage.getItem('openwa_v2_browser_install_job'), null);
    assert.equal((panel.querySelector('.browser-plugin-primary') as HTMLButtonElement).disabled, false);
  });
  assert.equal(findFetchCall('POST', '/api/infra/browsers/plugins/install'), undefined);
});

test('a temporary job lookup failure does not unlock duplicate installation', async () => {
  localStorage.setItem('openwa_user_role', 'admin');
  sessionStorage.setItem('openwa_v2_browser_install_job', PLUGIN_JOB.id);
  overrides = { pluginCapabilities: PLUGIN_CAPABILITIES, pluginJobError: { status: 503 } };
  resetFetchCalls(); renderInfrastructure();
  const panel = await rtl.screen.findByTestId('browser-plugin-manager');
  rtl.fireEvent.change(panel.querySelector('#browser-plugin-bundle')!, {target: {files: [new File(['ZIP fixture'], 'next.zip')]}});
  await rtl.within(panel).findByText('Unable to retrieve the installation job');
  assert.equal(sessionStorage.getItem('openwa_v2_browser_install_job'), PLUGIN_JOB.id);
  assert.equal((panel.querySelector('.browser-plugin-primary') as HTMLButtonElement).disabled, true);
  assert.equal(findFetchCall('POST', '/api/infra/browsers/plugins/install'), undefined);
  overrides.pluginJobError = undefined;
  overrides.pluginJob = {...PLUGIN_JOB, state: 'blocked', terminal: true, revision: 2, progressPercent: 100};
  rtl.fireEvent.click(rtl.within(panel).getByRole('button', {name: 'Retry'}));
  await rtl.waitFor(() => assert.equal((panel.querySelector('.browser-plugin-primary') as HTMLButtonElement).disabled, false));
});
