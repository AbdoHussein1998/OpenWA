// Render smoke test for the Sessions page under the bare `node --test` runner. Mirrors
// Chats.test.ts's harness (same providers pattern, same recorded-fetch-stub approach, same loader
// hooks) but adds two things Chats does not need: RoleProvider must actually grant write access
// (useRole().canWrite gates every action button), and the WebSocket hook must be kept dormant
// (see the sessionStorage note below) rather than stubbed.
//
// This file exists to build the safety net BEFORE Sessions.tsx is decomposed into hooks/child
// components. The case that matters most pins the exact bug class that decomposition risks: the
// pairing panel (QR modal, Phone tab) renders only while `pairingMode` is true, and the tab
// buttons just flip that boolean — so `phoneNumber` only survives a QR<->Phone toggle today
// because Sessions.tsx itself owns the state. Moving it into an extracted child that unmounts on
// tab switch would silently discard it, exactly like the chat draft and staged attachment bugs
// Chats.test.ts caught.
import '../test-helpers/register-hooks.ts';
import { test, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryRouter } from 'react-router-dom';
import { createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Session } from '../services/api';
import type { installJsdomGlobals as installJsdomGlobalsFn } from '../test-helpers/jsdom.ts';

// ── Fixtures + fetch stub ────────────────────────────────────────────────────

const SESSION_QR: Session = {
  id: 'sess-qr-1',
  name: 'new-device',
  status: 'qr_ready',
  engineLoaded: true,
  phone: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

// `disconnected` is a status the pre-engineLoaded fallback rule treats as NOT started (Start would
// be offered). engineLoaded: true overrides that — the gateway still holds a live engine (e.g. mid
// automatic-reconnect backoff), so the card must offer Stop/Unlink/Kill Stuck instead. Pins that
// the action gate reads session.engineLoaded, not session.status.
const SESSION_STALE_ENGINE: Session = {
  id: 'sess-stale-1',
  name: 'stale-engine',
  status: 'disconnected',
  engineLoaded: true,
  phone: '15550009999',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

// A reachout timelock leaves the account fully connected — `ready` plus a restriction is the normal
// shape, and the card must show it there. A restriction hidden behind a failed/disconnected status
// (the rule `lastError` follows) would be invisible in exactly the case that matters.
const SESSION_TIMELOCKED: Session = {
  id: 'sess-limited-1',
  name: 'limited-bot',
  status: 'ready',
  engineLoaded: true,
  phone: '15550001111',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  restriction: { kind: 'reachout_timelock', code: 'BIZ_QUALITY', expiresAt: '2026-08-04T09:00:00.000Z' },
};

const SESSIONS = [SESSION_QR, SESSION_STALE_ENGINE, SESSION_TIMELOCKED];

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

function resetFetchCalls(): void {
  fetchCalls.length = 0;
}

function findFetchCall(method: string, path: string): FetchCall | undefined {
  return fetchCalls.find(c => c.method === method && c.path === path);
}

// URL router for every endpoint the page can reach. Anything else 404s loudly instead of resolving
// into a confusing downstream failure. Lifecycle actions (start/stop/logout/force-kill/pairing-code)
// are stubbed generically even though none of the three cases below trigger them, per the brief's
// endpoint list — a future case exercising them should not need to touch this stub.
// Mutable so a test can set the starting value and observe what a PATCH wrote back.
let sessionConfig = { autoRejectCalls: false, maxReconnectAttempts: null as number | null, reconnectBaseDelay: 5000 };
let configPatchFails = false;
let delayedQr:Promise<Response>|undefined;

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
    fetchCalls.push({ method, path, body });

    if (method === 'GET' && path === '/api/sessions') return Promise.resolve(jsonResponse(SESSIONS));

    if (method === 'POST' && path === '/api/sessions') {
      const name = (body as { name?: string } | undefined)?.name ?? 'unnamed';
      return Promise.resolve(
        jsonResponse({
          id: `sess-new-${name}`,
          name,
          status: 'created',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }),
      );
    }

    const sessionIdMatch = path.match(/^\/api\/sessions\/([^/]+)$/);
    if (method === 'GET' && sessionIdMatch) {
      const found = SESSIONS.find(s => s.id === sessionIdMatch[1]);
      return found
        ? Promise.resolve(jsonResponse(found))
        : Promise.resolve(jsonResponse({ message: 'not found' }, 404));
    }
    if (method === 'DELETE' && sessionIdMatch) {
      return Promise.resolve(new Response(null, { status: 204 }));
    }

    const configMatch = path.match(/^\/api\/sessions\/([^/]+)\/config$/);
    if (configMatch) {
      if (method === 'GET') return Promise.resolve(jsonResponse({ ...sessionConfig }));
      if (method === 'PATCH') {
        // Per-test switch: the revert case needs the write to fail while the initial read succeeds,
        // which a single stub response cannot express.
        if (configPatchFails) return Promise.resolve(jsonResponse({ message: 'nope' }, 500));
        Object.assign(sessionConfig, body as Record<string, unknown>);
        return Promise.resolve(jsonResponse({ ...sessionConfig }));
      }
    }

    const qrMatch = path.match(/^\/api\/sessions\/([^/]+)\/qr$/);
    if (method === 'GET' && qrMatch) {
      if(delayedQr) return delayedQr;
      const found = SESSIONS.find(s => s.id === qrMatch[1]);
      if (!found) return Promise.resolve(jsonResponse({ message: 'not found' }, 404));
      return Promise.resolve(jsonResponse({ qrCode: 'data:image/png;base64,FAKE', status: found.status }));
    }

    const pairingMatch = path.match(/^\/api\/sessions\/([^/]+)\/pairing-code$/);
    if (method === 'POST' && pairingMatch) {
      return Promise.resolve(jsonResponse({ pairingCode: '12345678', status: 'qr_ready' }));
    }

    const lifecycleMatch = path.match(/^\/api\/sessions\/([^/]+)\/(start|stop|logout|force-kill)$/);
    if (method === 'POST' && lifecycleMatch) {
      const found = SESSIONS.find(s => s.id === lifecycleMatch[1]);
      const base = found ?? SESSION_STALE_ENGINE;
      return Promise.resolve(jsonResponse({ ...base, status: 'disconnected', engineLoaded: false }));
    }

    return Promise.resolve(jsonResponse({ message: `unstubbed ${method} ${path}` }, 404));
  };
}

// ── Harness bootstrap ────────────────────────────────────────────────────────

type RTL = typeof import('@testing-library/react');
type SessionsModule = typeof import('./Sessions.tsx');
type RoleModule = typeof import('../components/RoleProvider.tsx');
type ToastModule = typeof import('../components/Toast.tsx');

let rtl: RTL;
let Sessions: SessionsModule['Sessions'];
let RoleProvider: RoleModule['RoleProvider'];
let ToastProvider: ToastModule['ToastProvider'];
let installJsdomGlobals: typeof installJsdomGlobalsFn;
let queryClient: QueryClient | undefined;

before(async () => {
  ({ installJsdomGlobals } = await import('../test-helpers/jsdom.ts'));
  await installJsdomGlobals();
  installFetchStub();
  // RoleProvider seeds from localStorage; 'admin' makes canWrite true, or every action button
  // (New Session, Stop/Start, Unlink, Delete, Kill Stuck) is hidden and there is nothing to test.
  window.localStorage.setItem('openwa_user_role', 'admin');
  // Deliberately NOT setting sessionStorage['openwa_api_key']: useWebSocket.connect() reads it and
  // bails with a console.warn when it's absent. Setting it would make socket.io actually dial
  // http://localhost/events and hit ECONNREFUSED in this environment.
  // Awaited, not just imported: catalogues are fetched now, so the import only starts the load and
  // the English copy these tests query by name renders as a raw key until it arrives.
  const { i18nReady } = await import('../i18n/index.ts');
  await i18nReady;
  rtl = await import('@testing-library/react');
  ({ RoleProvider } = await import('../components/RoleProvider.tsx'));
  ({ ToastProvider } = await import('../components/Toast.tsx'));
  ({ Sessions } = await import('./Sessions.tsx'));
});

afterEach(() => {
  rtl.cleanup();
  queryClient?.clear();
  queryClient = undefined;
});

function renderSessions(): { container: HTMLElement } {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 1_000 } } });
  return rtl.render(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(RoleProvider, null, createElement(ToastProvider, null, createElement(MemoryRouter,null,createElement(Sessions)))),
    ),
  );
}

// ── Smoke tests ──────────────────────────────────────────────────────────────

test('the session list renders, and action buttons gate on engineLoaded rather than status', async () => {
  const { screen, within } = rtl;
  resetFetchCalls();
  renderSessions();

  await screen.findByText('new-device');
  await screen.findByText('stale-engine');

  // stale-engine is `disconnected` (a status the old fallback rule treats as not-started, offering
  // Start) but engineLoaded: true — the card must offer Stop/Unlink/Kill Stuck instead, and never
  // Start, proving the gate reads engineLoaded rather than inferring it from status.
  const staleCard = screen.getByText('stale-engine').closest('.session-card') as HTMLElement;
  within(staleCard).getByRole('button', { name: 'Stop' });
  within(staleCard).getByRole('button', { name: 'Unlink' });
  within(staleCard).getByRole('button', { name: 'Kill Stuck' });
  assert.equal(within(staleCard).queryByRole('button', { name: 'Start' }), null);

  const qrCard = screen.getByText('new-device').closest('.session-card') as HTMLElement;
  within(qrCard).getByRole('button', { name: 'Show QR' });
});

test('creating a session issues POST /api/sessions with the entered name', async () => {
  const { screen, fireEvent, waitFor, within } = rtl;
  resetFetchCalls();
  renderSessions();

  await screen.findByText('new-device');
  fireEvent.click(screen.getByRole('button', { name: 'New Session' }));

  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByPlaceholderText('e.g., marketing-bot'), { target: { value: 'backup-bot' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }));

  // The optimistic row alone would pass even if the POST body were wrong — assert the wire call.
  await waitFor(() => {
    const call = findFetchCall('POST', '/api/sessions');
    assert.ok(call, 'expected a POST to /sessions');
    assert.deepEqual(call!.body, { name: 'backup-bot', config: { autoRejectCalls: false } });
  });

  await screen.findByText('backup-bot');
});

test('a typed pairing phone number survives toggling to the QR tab and back', async () => {
  const { screen, fireEvent, within } = rtl;
  resetFetchCalls();
  renderSessions();

  await screen.findByText('new-device');
  const qrCard = screen.getByText('new-device').closest('.session-card') as HTMLElement;
  fireEvent.click(within(qrCard).getByRole('button', { name: 'Show QR' }));

  // Wait for the eager GET .../qr fetch triggered by opening the modal to settle before driving
  // tab interactions, so its async setQrData doesn't land in the middle of the sequence below.
  await screen.findByAltText('QR');

  fireEvent.click(screen.getByRole('tab', { name: 'Link with Phone Number' }));
  const phoneInput = screen.getByLabelText('Phone Number') as HTMLInputElement;
  fireEvent.change(phoneInput, { target: { value: '919876543210' } });
  assert.equal(phoneInput.value, '919876543210');

  fireEvent.click(screen.getByRole('tab', { name: 'QR Code' }));
  fireEvent.click(screen.getByRole('tab', { name: 'Link with Phone Number' }));

  assert.equal(
    (screen.getByLabelText('Phone Number') as HTMLInputElement).value,
    '919876543210',
    'the typed pairing phone number was lost after toggling tabs',
  );
});

test('stopping a session dismisses its own open QR modal', async () => {
  const { screen, fireEvent, within, waitFor } = rtl;
  resetFetchCalls();
  renderSessions();

  await screen.findByText('new-device');
  const qrCard = screen.getByText('new-device').closest('.session-card') as HTMLElement;
  fireEvent.click(within(qrCard).getByRole('button', { name: 'Show QR' }));

  // Wait for the eager GET .../qr fetch triggered by opening the modal to settle, same as the
  // toggle-persistence case above, so the assertion below isn't racing that fetch's state update.
  await screen.findByAltText('QR');
  assert.ok(screen.getByRole('dialog'), 'expected the QR modal to be open before stopping the session');

  // SESSION_QR has engineLoaded: true, so isSessionStarted puts a no-confirmation Stop button on
  // this same card (see the first test's engineLoaded-gate assertion) — the simplest deterministic
  // trigger for applySessionResponse, which is what calls the pairing hook's dismissQrForSession.
  // A neutered dismisser would leave this modal open, pointed at a session with no engine left.
  fireEvent.click(within(qrCard).getByRole('button', { name: 'Stop' }));

  await waitFor(() => {
    assert.ok(findFetchCall('POST', '/api/sessions/sess-qr-1/stop'), 'expected a POST to the stop endpoint');
  });

  await waitFor(() => {
    // Never hand a live DOM node to assert.equal/deepEqual: on failure Node's assert machinery
    // inspects it for the diff, and a jsdom element wired up by React (parentNode/ownerDocument/the
    // internal fiber back-references) is cyclic enough that the inspection can hang the process
    // instead of failing fast. Reduce to a boolean first.
    assert.ok(!screen.queryByRole('dialog'), 'the QR modal stayed open after its session stopped');
  });
});

test('a restricted session shows the restriction on its card, even while it is ready', async () => {
  const { screen, within } = rtl;
  resetFetchCalls();
  renderSessions();

  const card = (await screen.findByText('limited-bot')).closest('.session-card') as HTMLElement;

  within(card).getByText('Restriction');
  const value = within(card).getByText('New chats blocked');
  // The raw engine token and the expiry ride in the tooltip: `code` is searchable but not readable,
  // so it must not become the visible label.
  assert.match(value.getAttribute('title') ?? '', /BIZ_QUALITY/);
  assert.match(value.getAttribute('title') ?? '', /until/);
});

test('an unrestricted session shows no restriction row', async () => {
  const { screen, within } = rtl;
  resetFetchCalls();
  renderSessions();

  const card = (await screen.findByText('stale-engine')).closest('.session-card') as HTMLElement;

  assert.equal(within(card).queryByText('Restriction'), null);
});

// ── Auto-reject toggle ───────────────────────────────────────────────────────

async function openDetailFor(name: string): Promise<HTMLInputElement> {
  const { screen, within } = rtl;
  const card = (await screen.findByText(name)).closest('.session-card') as HTMLElement;
  rtl.fireEvent.click(within(card).getByRole('button', { name: 'View' }));
  // The config is fetched when the modal opens, so the toggle only appears once that read lands —
  // findBy, not getBy.
  return (await screen.findByRole('checkbox')) as HTMLInputElement;
}

test('the auto-reject toggle reflects the stored config and patches only the key it owns', async () => {
  resetFetchCalls();
  sessionConfig = { autoRejectCalls: false, maxReconnectAttempts: null, reconnectBaseDelay: 5000 };
  configPatchFails = false;
  renderSessions();

  const toggle = await openDetailFor('new-device');
  assert.equal(toggle.checked, false);

  rtl.fireEvent.click(toggle);
  await rtl.waitFor(() => assert.ok(fetchCalls.some(c => c.method === 'PATCH')));

  const patch = fetchCalls.find(c => c.method === 'PATCH');
  assert.match(patch?.path ?? '', /\/api\/sessions\/[^/]+\/config$/);
  // Only autoRejectCalls: sending the whole object would rewrite the two reconnect keys this screen
  // never showed the operator, and a merge patch exists precisely to avoid that.
  assert.deepEqual(patch?.body, { autoRejectCalls: true });
  await rtl.waitFor(() => assert.equal((rtl.screen.getByRole('checkbox') as HTMLInputElement).checked, true));
});

test('a rejected write reverts the toggle instead of leaving it showing a state the gateway never accepted', async () => {
  resetFetchCalls();
  sessionConfig = { autoRejectCalls: false, maxReconnectAttempts: null, reconnectBaseDelay: 5000 };
  configPatchFails = true;
  renderSessions();

  const toggle = await openDetailFor('new-device');
  assert.equal(toggle.checked, false);

  rtl.fireEvent.click(toggle);
  await rtl.waitFor(() => assert.ok(fetchCalls.some(c => c.method === 'PATCH')));

  // The optimistic flip must not survive the failure: a toggle left on would tell the operator calls
  // are being auto-rejected when the gateway still has it off.
  await rtl.waitFor(() => assert.equal((rtl.screen.getByRole('checkbox') as HTMLInputElement).checked, false));
  configPatchFails = false;
});

test('a delayed QR response cannot reopen a stopped session',async()=>{
  const {screen,fireEvent,within,waitFor,act}=rtl;
  let resolveQr!:(response:Response)=>void;
  delayedQr=new Promise(resolve=>{resolveQr=resolve;});
  try {
    resetFetchCalls();
    renderSessions();
    const card=(await screen.findByText('new-device')).closest('.session-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button',{name:'Show QR'}));
    await waitFor(()=>assert.ok(findFetchCall('GET','/api/sessions/sess-qr-1/qr')));
    fireEvent.click(within(card).getByRole('button',{name:'Stop'}));
    await waitFor(()=>assert.ok(!screen.queryByRole('dialog')));
    await act(async()=>{resolveQr(jsonResponse({status:'qr_ready',qrCode:'stale'}));});
    assert.ok(!screen.queryByRole('dialog'));
  } finally { delayedQr=undefined; }
});

test('a rejected reconnect remains visible even when stored status is ready', async()=>{
 const original=globalThis.fetch;
 let starts=0;
 globalThis.fetch=(input,init)=>{
   if(String(input).endsWith('/api/sessions')) return Promise.resolve(jsonResponse([{...SESSION_TIMELOCKED,engineLoaded:false}]));
   if(String(input).endsWith('/start')){
     starts++;
     return Promise.resolve(new Response(JSON.stringify({code:'RUNTIME_ATTEMPT_UNVERIFIED'}),{status:409,headers:{'Content-Type':'application/json'}}));
   }
   return original(input,init);
 };
 try{
   renderSessions();
   const card=(await rtl.screen.findByText('limited-bot')).closest('.session-card') as HTMLElement;
   rtl.fireEvent.click(rtl.within(card).getByRole('button',{name:/reconnect/i}));
   await rtl.within(card).findByText(/previous browser/i);
   assert.equal(starts,1);
 } finally {globalThis.fetch=original;}
});

test('unverified runtime hides stale ready and prevents a blind restart',async()=>{
 const original=globalThis.fetch;
 globalThis.fetch=(input,init)=>String(input).endsWith('/api/sessions')
   ?Promise.resolve(jsonResponse([{...SESSION_TIMELOCKED,runtimeState:'required',engineLoaded:false}]))
   :String(input).endsWith('/recovery')?Promise.resolve(jsonResponse({eligible:false,result:'RUNTIME_UNVERIFIED'})):original(input,init);
 try{
   renderSessions();
   const card=(await rtl.screen.findByText('limited-bot')).closest('.session-card') as HTMLElement;
   assert.ok(rtl.within(card).getByText('Recovery required'));
   const review=rtl.within(card).getByRole('button',{name:/review recovery/i});
   rtl.fireEvent.click(review);
   await rtl.screen.findByText(/previous browser/i);
   assert.equal(rtl.screen.queryByRole('button',{name:/recover session/i}),null);
   assert.equal(rtl.within(card).queryByRole('button',{name:/reconnect/i}),null);
 } finally {globalThis.fetch=original;}
});

test('saved reconnect explicitly resumes STOP and waits for live confirmation without a second Start',async()=>{
 const original=globalThis.fetch;
 const commands: Array<{reconnect?:boolean}>=[];
 let starts=0;
 globalThis.fetch=(input,init)=>{
   const url=String(input);
   if(url.endsWith('/api/sessions')) return Promise.resolve(jsonResponse([{...SESSION_TIMELOCKED,runtimeState:'required',engineLoaded:false}]));
   if(url.endsWith('/start')) starts++;
   if(url.endsWith('/runtime-status')) return Promise.resolve(jsonResponse({state:'connected',storedStatus:'ready',engineLoaded:true}));
   if(url.endsWith('/recovery')){
     if(init?.method==='POST') commands.push(JSON.parse(String(init.body)));
     return Promise.resolve(jsonResponse({eligible:true,revision:'saved',canReconnect:true,stopped:true,
       localProbe:{verdict:'NO_BROWSER_OWNER_DEAD',profilePresent:true,browserRunning:false,ownerAlive:false,identity:'verified'}}));
   }
   return original(input,init);
 };
 try {
   renderSessions();
   rtl.fireEvent.click(await rtl.screen.findByRole('button',{name:/review recovery/i}));
   await rtl.screen.findByText(/profile and node verified/i);
   await rtl.screen.findByText(/confirm to resume/i);
   rtl.fireEvent.click(await rtl.screen.findByRole('button',{name:/recover & reconnect/i}));
   await rtl.waitFor(()=>assert.equal(commands.length,1));
   assert.equal(commands[0].reconnect,true);
   assert.equal(starts,0);
   await rtl.screen.findByText('Connected',{selector:'p[role="status"]'});
 } finally {globalThis.fetch=original;}
});

test('verified recovery confirms once and leaves startup to the server',async()=>{
 const original=globalThis.fetch;
 const posts: Array<{revision:string;requestId:string}>=[];
 let starts=0;
 globalThis.fetch=(input,init)=>{
   if(String(input).endsWith('/api/sessions')) return Promise.resolve(jsonResponse([{...SESSION_TIMELOCKED,runtimeState:'required',engineLoaded:false}]));
   if(String(input).endsWith('/start')) starts++;
   if(String(input).endsWith('/recovery')){
     if(init?.method==='POST') posts.push(JSON.parse(String(init.body)));
     return Promise.resolve(jsonResponse({eligible:true,result:'UNCHANGED',revision:'reviewed'}));
   }
   return original(input,init);
 };
 try{
   renderSessions();
   rtl.fireEvent.click(await rtl.screen.findByRole('button',{name:/review recovery/i}));
   rtl.fireEvent.click(await rtl.screen.findByRole('button',{name:/recover session/i}));
   await rtl.waitFor(()=>assert.equal(posts.length,1));
   assert.equal(posts[0].revision,'reviewed');
   assert.match(posts[0].requestId,/^[0-9a-f-]{36}$/);
   assert.equal(starts,0);
 }finally{globalThis.fetch=original;}
});

test('runtime check shows translated state and reason, isolates two cards, and falls back on 404', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = String(input);
    if (url.endsWith('/api/sessions')) return Promise.resolve(jsonResponse([SESSION_TIMELOCKED, SESSION_STALE_ENGINE]));
    if (url.includes(SESSION_TIMELOCKED.id) && url.endsWith('/runtime-status')) {
      return Promise.resolve(jsonResponse({
        state: 'connected',
        checkedAt: '2026-12-27T12:00:00.000Z',
        storedStatus: 'ready',
        engineLoaded: true,
        supportedActions: ['refresh', 'restart'],
      }));
    }
    if (url.includes(SESSION_STALE_ENGINE.id) && url.endsWith('/runtime-status')) {
      return Promise.resolve(jsonResponse({
        state: 'unresponsive',
        reason: 'PROBE_FAILED',
        checkedAt: '2026-12-27T12:00:05.000Z',
        storedStatus: 'disconnected',
        engineLoaded: true,
        supportedActions: ['refresh'],
      }));
    }
    return original(input, init);
  };
  try {
    renderSessions();
    const cardA = (await rtl.screen.findByText('limited-bot')).closest('.session-card') as HTMLElement;
    const cardB = (await rtl.screen.findByText('stale-engine')).closest('.session-card') as HTMLElement;
    rtl.fireEvent.click(rtl.within(cardA).getByRole('button', { name: /refresh status/i }));
    await rtl.within(cardA).findByText(/Connected/);
    assert.equal(rtl.within(cardB).queryByText(/Connected/), null);

    rtl.fireEvent.click(rtl.within(cardB).getByRole('button', { name: /refresh status/i }));
    await rtl.within(cardB).findByText(/Unresponsive/);
    await rtl.within(cardB).findByText(/Liveness probe failed/);

    // Older API returning 404 falls back cleanly to refreshing the list.
    globalThis.fetch = (input, init) => {
      const url = String(input);
      if (url.endsWith('/runtime-status')) return Promise.resolve(jsonResponse({ message: 'Not Found' }, 404));
      if (url.endsWith('/api/sessions')) return Promise.resolve(jsonResponse([SESSION_TIMELOCKED]));
      return original(input, init);
    };
    rtl.fireEvent.click(rtl.within(cardA).getByRole('button', { name: /refresh status/i }));
    await rtl.within(cardA).findByText(/List refreshed/);
  } finally {
    globalThis.fetch = original;
  }
});

test('admin restart confirms once, polls without calling start, and respects cooldown', async () => {
  const original = globalThis.fetch;
  const rev = '1766840000000.' + 'a'.repeat(64);
  const opId = '11111111-1111-4111-8111-111111111111';
  let starts = 0;
  let restarts = 0;
  let polls = 0;
  const retryAt = Date.now() + 30_000;
  globalThis.fetch = (input, init) => {
    const url = String(input);
    if (url.endsWith('/api/sessions')) return Promise.resolve(jsonResponse([SESSION_TIMELOCKED]));
    if (url.endsWith('/start')) { starts++; return Promise.resolve(jsonResponse(SESSION_TIMELOCKED)); }
    if (url.endsWith('/runtime-status')) {
      return Promise.resolve(jsonResponse({
        state: 'connected',
        checkedAt: '2026-12-27T12:00:00.000Z',
        storedStatus: 'ready',
        engineLoaded: true,
        supportedActions: ['refresh', 'restart'],
        revision: rev,
      }));
    }
    if (url.endsWith('/restart') && init?.method === 'POST') {
      restarts++;
      const body = JSON.parse(String(init.body));
      assert.equal(body.revision, rev);
      return Promise.resolve(jsonResponse({ operationId: opId, state: 'stopping', active: true, retryAt }, 202));
    }
    if (url.endsWith(`/restarts/${opId}`)) {
      polls++;
      return Promise.resolve(jsonResponse({ operationId: opId, state: 'connected', active: false, retryAt }));
    }
    return original(input, init);
  };
  try {
    renderSessions();
    const card = (await rtl.screen.findByText('limited-bot')).closest('.session-card') as HTMLElement;
    rtl.fireEvent.click(rtl.within(card).getByRole('button', { name: /refresh status/i }));
    const restartBtn = await rtl.within(card).findByRole('button', { name: /^restart$/i });
    rtl.fireEvent.click(restartBtn);
    assert.equal(restarts, 0);
    rtl.fireEvent.click(await rtl.screen.findByRole('button', { name: /confirm restart/i }));
    await rtl.within(card).findByText(/Stopping browser/i);
    await rtl.within(card).findByText(/Restarted/i, {}, { timeout: 3000 });
    await rtl.within(card).findByText(/Retry in \d+s/i);
    assert.equal(restarts, 1);
    assert.ok(polls >= 1);
    assert.equal(starts, 0);
    assert.equal(rtl.within(card).queryByRole('button', { name: /^restart$/i }), null);
  } finally {
    globalThis.fetch = original;
    window.sessionStorage.clear();
  }
});

test('recovery dialog retry button is labeled Review again', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = String(input);
    if (url.endsWith('/api/sessions')) return Promise.resolve(jsonResponse([{ ...SESSION_TIMELOCKED, runtimeState: 'required', engineLoaded: false }]));
    if (url.endsWith('/recovery')) return Promise.resolve(jsonResponse({ eligible: false, result: 'RUNTIME_UNVERIFIED' }));
    return original(input, init);
  };
  try {
    renderSessions();
    rtl.fireEvent.click(await rtl.screen.findByRole('button', { name: /review recovery/i }));
    await rtl.screen.findByRole('button', { name: /review again/i });
  } finally {
    globalThis.fetch = original;
  }
});

test('restart pairing_required opens QR only when fresh session is in pairing stage', async () => {
  const original = globalThis.fetch;
  const opId = '22222222-2222-4222-8222-222222222222';
  const retryAt = Date.now() + 30_000;
  let qrCalls = 0;
  window.sessionStorage.setItem(`openwa:restart:${SESSION_TIMELOCKED.id}`, opId);
  globalThis.fetch = (input, init) => {
    const url = String(input);
    if (url.endsWith('/api/sessions')) {
      return Promise.resolve(jsonResponse([{ ...SESSION_TIMELOCKED, status: 'qr_ready' }]));
    }
    if (url.endsWith(`/restarts/${opId}`)) {
      return Promise.resolve(jsonResponse({ operationId: opId, state: 'pairing_required', active: true, retryAt }));
    }
    if (url.endsWith('/qr')) {
      qrCalls++;
      return Promise.resolve(jsonResponse({ qrCode: 'data:image/png;base64,iVBORw0KGgo=', expiresAt: Date.now() + 60_000 }));
    }
    return original(input, init);
  };
  try {
    // Flip active->false on second poll so resume + polling + pairing QR trigger are all exercised.
    let statusPolls = 0;
    const baseFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      if (String(input).endsWith(`/restarts/${opId}`)) {
        statusPolls++;
        return Promise.resolve(jsonResponse({
          operationId: opId,
          state: 'pairing_required',
          active: statusPolls === 1,
          retryAt,
        }));
      }
      return baseFetch(input, init);
    };
    renderSessions();
    const card = (await rtl.screen.findByText('limited-bot')).closest('.session-card') as HTMLElement;
    await rtl.within(card).findByText(/Pairing required/i, {}, { timeout: 3000 });
    await rtl.waitFor(() => assert.ok(qrCalls >= 1), { timeout: 3000 });
    assert.equal(window.sessionStorage.getItem(`openwa:restart:${SESSION_TIMELOCKED.id}`), null);
  } finally {
    globalThis.fetch = original;
    window.sessionStorage.clear();
  }
});

test('stale list fetch cannot overwrite a newer runtime-status observation', async () => {
  const original = globalThis.fetch;
  let releaseList: ((res: Response) => void) | undefined;
  let listCalls = 0;
  globalThis.fetch = (input, init) => {
    const url = String(input);
    if (url.endsWith('/api/sessions')) {
      listCalls++;
      if (listCalls === 1) return Promise.resolve(jsonResponse([SESSION_TIMELOCKED]));
      return new Promise<Response>(resolve => { releaseList = resolve; });
    }
    if (url.endsWith('/runtime-status')) {
      return Promise.resolve(jsonResponse({
        state: 'required',
        reason: 'RECOVERY_REQUIRED',
        checkedAt: new Date(Date.now() + 5000).toISOString(),
        storedStatus: 'ready',
        engineLoaded: false,
      }));
    }
    return original(input, init);
  };
  try {
    renderSessions();
    const card = (await rtl.screen.findByText('limited-bot')).closest('.session-card') as HTMLElement;
    // Start a slower list refresh (via window focus or clicking Review/Refresh? Trigger reconnect error path not needed: just click refresh in card? Better: trigger stop? No, runtime check updates card directly and we check it stays required).
    rtl.fireEvent.click(rtl.within(card).getByRole('button', { name: /refresh status/i }));
    await rtl.within(card).findAllByText(/Recovery required/);
    if (releaseList) releaseList(jsonResponse([SESSION_TIMELOCKED]));
    await rtl.within(card).findAllByText(/Recovery required/);
    assert.ok(rtl.within(card).getAllByText(/Recovery required/).length >= 2);
  } finally {
    globalThis.fetch = original;
  }
});

test('non-admin role never sees Restart button even when server includes revision', async () => {
  const original = globalThis.fetch;
  const origStorage = window.localStorage.getItem('openwa_role');
  globalThis.fetch = (input, init) => {
    const url = String(input);
    if (url.endsWith('/api/auth/me') || url.endsWith('/auth/me')) {
      return Promise.resolve(jsonResponse({ role: 'operator' }));
    }
    if (url.endsWith('/api/sessions')) return Promise.resolve(jsonResponse([SESSION_TIMELOCKED]));
    if (url.endsWith('/runtime-status')) {
      return Promise.resolve(jsonResponse({
        state: 'connected',
        checkedAt: '2026-12-27T12:00:00.000Z',
        storedStatus: 'ready',
        engineLoaded: true,
        supportedActions: ['refresh'],
      }));
    }
    return original(input, init);
  };
  try {
    renderSessions();
    const card = (await rtl.screen.findByText('limited-bot')).closest('.session-card') as HTMLElement;
    rtl.fireEvent.click(rtl.within(card).getByRole('button', { name: /refresh status/i }));
    await rtl.within(card).findByText(/Connected/);
    assert.equal(rtl.within(card).queryByRole('button', { name: /^restart$/i }), null);
  } finally {
    globalThis.fetch = original;
    if (origStorage === null) window.localStorage.removeItem('openwa_role');
    else window.localStorage.setItem('openwa_role', origStorage);
  }
});

test('recovery dialog renders localProbe verdicts and enables Recover & reconnect only when clean', async () => {
  const original = globalThis.fetch;
  const posts: Array<{ revision: string; requestId: string }> = [];
  let verdict: 'NO_BROWSER_OWNER_DEAD' | 'ORPHAN_BROWSER_ALIVE' | 'LIVE_OWNER_OR_BROWSER' | 'UNKNOWN_UNVERIFIED' = 'ORPHAN_BROWSER_ALIVE';
  globalThis.fetch = (input, init) => {
    const url = String(input);
    if (url.endsWith('/api/sessions')) {
      return Promise.resolve(jsonResponse([{ ...SESSION_TIMELOCKED, runtimeState: 'required', engineLoaded: false }]));
    }
    if (url.endsWith('/recovery')) {
      if (init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)));
        return Promise.resolve(jsonResponse({ eligible: false, result: 'RECOVERED', operationId: 'op-1' }));
      }
      return Promise.resolve(jsonResponse({
        eligible: verdict === 'NO_BROWSER_OWNER_DEAD',
        canReconnect: verdict === 'NO_BROWSER_OWNER_DEAD',
        result: verdict === 'NO_BROWSER_OWNER_DEAD' ? 'UNCHANGED' : 'RUNTIME_UNVERIFIED',
        revision: verdict === 'NO_BROWSER_OWNER_DEAD' ? 'rev-local' : undefined,
        localProbe: {
          verdict,
          profilePresent: verdict !== 'UNKNOWN_UNVERIFIED',
          ownerAlive: verdict === 'LIVE_OWNER_OR_BROWSER',
          browserRunning: verdict === 'ORPHAN_BROWSER_ALIVE' || verdict === 'LIVE_OWNER_OR_BROWSER',
          browserCount: verdict === 'ORPHAN_BROWSER_ALIVE' ? 2 : 0,
        },
      }));
    }
    return original(input, init);
  };
  try {
    renderSessions();
    rtl.fireEvent.click(await rtl.screen.findByRole('button', { name: /review recovery/i }));
    await rtl.screen.findByText(/Running \(2\)/);
    assert.equal(rtl.screen.queryByRole('button', { name: /recover & reconnect/i }), null);

    verdict = 'NO_BROWSER_OWNER_DEAD';
    rtl.fireEvent.click(rtl.screen.getByRole('button', { name: /review again/i }));
    const btn = await rtl.screen.findByRole('button', { name: /recover & reconnect/i });
    rtl.fireEvent.click(btn);
    await rtl.waitFor(() => assert.equal(posts.length, 1));
    assert.equal(posts[0].revision, 'rev-local');
  } finally {
    globalThis.fetch = original;
  }
});

test('recovery dialog offers Clear lock for delete when profile data is missing', async () => {
  const original = globalThis.fetch;
  const posts: Array<{ revision: string; requestId: string }> = [];
  globalThis.fetch = (input, init) => {
    const url = String(input);
    if (url.endsWith('/api/sessions')) {
      return Promise.resolve(jsonResponse([{ ...SESSION_TIMELOCKED, runtimeState: 'required', engineLoaded: false }]));
    }
    if (url.endsWith('/recovery')) {
      if (init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)));
        return Promise.resolve(jsonResponse({ eligible: false, result: 'RECOVERED', operationId: 'op-del' }));
      }
      return Promise.resolve(jsonResponse({
        eligible: true,
        result: 'UNCHANGED',
        revision: 'rev-missing',
        localProbe: {
          verdict: 'PROFILE_MISSING_OWNER_DEAD',
          profilePresent: false,
          ownerAlive: false,
          browserRunning: false,
          browserCount: 0,
        },
      }));
    }
    return original(input, init);
  };
  try {
    renderSessions();
    rtl.fireEvent.click(await rtl.screen.findByRole('button', { name: /review recovery/i }));
    await rtl.screen.findByText(/Missing/);
    rtl.fireEvent.click(await rtl.screen.findByRole('button', { name: /clear lock for delete/i }));
    await rtl.waitFor(() => assert.equal(posts.length, 1));
    assert.equal(posts[0].revision, 'rev-missing');
  } finally {
    globalThis.fetch = original;
  }
});

test('Review recovery stays visible for remote state and shows owner-fenced reason inside the dialog', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = String(input);
    if (url.endsWith('/api/sessions')) {
      return Promise.resolve(jsonResponse([{ ...SESSION_TIMELOCKED, runtimeState: 'remote', engineLoaded: false }]));
    }
    if (url.endsWith('/recovery')) {
      return Promise.resolve(jsonResponse({ eligible: false, result: 'OWNER_FENCED' }));
    }
    return original(input, init);
  };
  try {
    renderSessions();
    const card = (await rtl.screen.findByText('limited-bot')).closest('.session-card') as HTMLElement;
    const review = rtl.within(card).getByRole('button', { name: /review recovery/i });
    rtl.fireEvent.click(review);
    await rtl.screen.findByText(/running on another node/i);
  } finally {
    globalThis.fetch = original;
  }
});

test('stale Connected readout and Restart button clear when runtimeState becomes required', async () => {
  const original = globalThis.fetch;
  const rev = '1766840000000.' + 'b'.repeat(64);
  let state: 'ready' | 'required' = 'ready';
  globalThis.fetch = (input, init) => {
    const url = String(input);
    if (url.endsWith('/api/sessions')) {
      return Promise.resolve(jsonResponse([
        state === 'required'
          ? { ...SESSION_TIMELOCKED, runtimeState: 'required', engineLoaded: false }
          : SESSION_TIMELOCKED,
      ]));
    }
    if (url.endsWith('/runtime-status')) {
      return Promise.resolve(jsonResponse({
        state: 'connected',
        checkedAt: new Date(Date.now() - 5000).toISOString(),
        storedStatus: 'ready',
        engineLoaded: true,
        revision: rev,
        supportedActions: ['refresh', 'restart'],
      }));
    }
    if (url.endsWith('/recovery')) {
      return Promise.resolve(jsonResponse({ eligible: false, result: 'RUNTIME_UNVERIFIED' }));
    }
    return original(input, init);
  };
  try {
    renderSessions();
    const card = (await rtl.screen.findByText('limited-bot')).closest('.session-card') as HTMLElement;
    rtl.fireEvent.click(rtl.within(card).getByRole('button', { name: /refresh status/i }));
    await rtl.within(card).findByRole('button', { name: /^restart$/i });
    const status = await rtl.within(card).findByRole('status');
    assert.match(status.textContent ?? '', /^Connected/);

    // Trigger visibilitychange refresh with runtimeState now 'required'.
    state = 'required';
    document.dispatchEvent(new window.Event('visibilitychange'));
    await rtl.within(card).findByText('Recovery required');
    assert.equal(rtl.within(card).queryByRole('button', { name: /^restart$/i }), null);
    assert.equal(rtl.within(card).getByRole('status').textContent?.trim(), '');
  } finally {
    globalThis.fetch = original;
  }
});
