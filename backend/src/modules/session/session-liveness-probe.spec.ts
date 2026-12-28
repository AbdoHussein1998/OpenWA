import { probeSession } from './session-liveness-probe';
it('returns true/false without sharing state across distinct engine instances', async () => {
  const ok = { probeLiveness: jest.fn(async () => true) } as never;
  const fail = { probeLiveness: jest.fn(async () => { throw new Error('boom'); }) } as never;
  expect(await probeSession(ok)).toBe(true);
  expect(await probeSession(fail)).toBe(false);
  expect(await probeSession(ok)).toBe(true);
});

it('coalesces concurrent checks and keeps a hung probe isolated', async () => {
  jest.useFakeTimers();
  try {
    const probeLiveness = jest.fn(() => new Promise<boolean>(() => {}));
    const engine = { probeLiveness } as never;
    const checks = [probeSession(engine), probeSession(engine)];
    await jest.advanceTimersByTimeAsync(15000);
    expect(await Promise.all(checks)).toEqual([false, false]);
    const retry = probeSession(engine);
    await jest.advanceTimersByTimeAsync(15000);
    expect(await retry).toBe(false);
    expect(probeLiveness).toHaveBeenCalledTimes(1);
    expect(await probeSession({} as never)).toBeUndefined();
  } finally {
    jest.useRealTimers();
  }
});
