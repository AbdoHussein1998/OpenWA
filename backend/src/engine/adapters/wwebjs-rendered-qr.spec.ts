import type { Client } from 'whatsapp-web.js';
import { installRenderedQr, readLoginView } from './wwebjs-rendered-qr';

describe('WhatsApp Web login-only bundle', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function fixture() {
    const inject = jest.fn().mockResolvedValue(undefined);
    const evaluate = jest.fn();
    const client = { inject, pupPage: { evaluate }, emit: jest.fn() };
    const failure = jest.fn();
    const stop = installRenderedQr(client as unknown as Client, () => true, failure);
    return { client, inject, evaluate, stop, failure };
  }
  it('delegates a normal socket login without emitting a duplicate', async () => {
    const { client, inject, evaluate, stop } = fixture();
    evaluate.mockResolvedValue({ socket: true, qr: null });
    await client.inject();
    expect(inject).toHaveBeenCalledTimes(1);
    expect(client.emit).not.toHaveBeenCalled();
    stop();
  });
  it('delivers rotations once and hands off to the native login handler', async () => {
    const { client, inject, evaluate, stop } = fixture();
    evaluate
      .mockResolvedValueOnce({ qr: 'one' })
      .mockResolvedValueOnce({ qr: 'one' })
      .mockResolvedValueOnce({ qr: 'two' })
      .mockResolvedValue({ socket: true });
    await client.inject();
    await jest.advanceTimersByTimeAsync(5000);
    expect(client.emit.mock.calls).toEqual([
      ['qr', 'one'],
      ['qr', 'two'],
    ]);
    expect(inject).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
    stop();
  });
  it('drops a late read after teardown', async () => {
    const { client, evaluate, stop } = fixture();
    evaluate.mockResolvedValue({ qr: 'stale' });
    const task = client.inject();
    stop();
    await task;
    expect(client.emit).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });
  it('keeps the upstream timeout path for a page without a QR', async () => {
    const { client, inject, evaluate, stop } = fixture();
    evaluate.mockResolvedValue({ socket: false, qr: null });
    const task = client.inject();
    await jest.advanceTimersByTimeAsync(12500);
    await task;
    expect(inject).toHaveBeenCalledTimes(1);
    stop();
  });
  it('reads only a visible first-party QR while the socket is unavailable', () => {
    const ref = 'a,'.repeat(50) + 'x';
    const canvas = { getClientRects: () => [{}], closest: () => ({ getAttribute: () => ref }) };
    const run = new Function(
      'location',
      'document',
      'window',
      'getComputedStyle',
      'return (' + readLoginView.toString() + ')()',
    );
    const check = (origin: string, visibility: string) =>
      run({ origin }, { querySelector: () => canvas }, { require: () => null }, () => ({ visibility }));
    expect(check('https://example.org', 'visible').qr).toBeNull();
    expect(check('https://web.whatsapp.com', 'hidden').qr).toBeNull();
    expect(check('https://web.whatsapp.com', 'visible').qr).toBe(ref);
  });
});
