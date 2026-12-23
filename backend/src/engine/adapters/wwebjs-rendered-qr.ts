import type { Client } from 'whatsapp-web.js';

type LoginView = { socket: boolean; qr: string | null };

// Runs in the page. Only read the visible first-party pairing canvas. Never log
// the reference, serialize the page, or send pairing data to a third party.
export function readLoginView(): LoginView {
  const empty = { socket: false, qr: null };
  if (location.origin !== 'https://web.whatsapp.com') return empty;
  const wa = window as unknown as { require?: (name: string) => { Socket?: { state?: string } } | null };
  try {
    if (wa.require?.('WAWebSocketModel')?.Socket?.state) return { socket: true, qr: null };
  } catch {
    /* The login-only bundle can omit a dependency of WAWebSocketModel. */
  }
  const canvas = document.querySelector<HTMLCanvasElement>('[data-ref] canvas');
  if (!canvas || !canvas.getClientRects().length || getComputedStyle(canvas).visibility === 'hidden')
    return empty;
  const qr = canvas.closest('[data-ref]')?.getAttribute('data-ref');
  if (!qr || qr.length > 2048 || qr.length < 80 || /[\s\x00-\x1f]/.test(qr) || qr.split(',').length < 4)
    return empty;
  return { socket: false, qr };
}

/**
 * whatsapp-web.js 1.34.8 waits for Socket.state before registering its QR listener.
 * Some login pages display a valid rotating QR before that module is available.
 * Keep upstream navigation handling and return control to inject as soon as possible.
 */
export function installRenderedQr(client: Client, active: () => boolean, onFailure: () => void): () => void {
  const runtime = client as unknown as { inject?: () => Promise<void> };
  const original = runtime.inject;
  if (typeof original !== 'function') return () => undefined;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let previous: string | null = null;
  const cancel = () => {
    generation++;
    clearTimeout(timer);
    previous = null;
  };
  runtime.inject = async () => {
    const turn = ++generation;
    clearTimeout(timer);
    const page = client.pupPage;
    if (!page || !active()) return original.call(client);
    const current = () => generation === turn && active() && client.pupPage === page;
    const check = async () => {
      const view = await page.evaluate(readLoginView);
      if (!current()) return true;
      if (view.socket) {
        previous = null;
        await original.call(client);
        return true;
      }
      if (view.qr && view.qr !== previous) {
        previous = view.qr;
        client.emit('qr', view.qr);
      }
      return false;
    };
    // Before a code appears, leave most of the engine's startup budget for upstream.
    const until = Date.now() + 12_000;
    while (current() && !previous) {
      if (await check()) return;
      if (previous) break;
      if (Date.now() >= until) return original.call(client);
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    const poll = async () => {
      if (!current()) return;
      try {
        if (await check()) return;
      } catch {
        if (current()) onFailure();
        return;
      }
      if (current()) timer = setTimeout(poll, 1000);
    };
    if (current()) timer = setTimeout(poll, 1000);
  };
  return () => {
    cancel();
    runtime.inject = original;
  };
}
