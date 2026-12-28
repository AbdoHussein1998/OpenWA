import type { IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';

export const SESSION_WATCHDOG_PROBE_TIMEOUT_MS = 15_000;
const pending = new WeakMap<IWhatsAppEngine, Promise<boolean>>();

// Keep the slot until the actual adapter call settles, even after the caller times out.
export async function probeSession(engine: IWhatsAppEngine): Promise<boolean | undefined> {
  if (!engine.probeLiveness) return undefined;
  let work = pending.get(engine);
  if (!work) {
    work = Promise.resolve()
      .then(() => engine.probeLiveness!())
      .catch(() => false)
      .finally(() => pending.delete(engine));
    pending.set(engine, work);
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), SESSION_WATCHDOG_PROBE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
