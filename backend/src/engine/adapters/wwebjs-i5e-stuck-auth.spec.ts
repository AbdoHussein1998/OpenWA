import { EventEmitter } from 'node:events';
import { WwebjsStuckAuth, type WwebjsStuckAuthHost } from './wwebjs-stuck-auth';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import type { Client } from 'whatsapp-web.js';

describe('I5e: isolated-volume stuck auth cannot delete a legacy profile', () => {
  it('keeps a saved direct profile intact when authentication stalls', async () => {
    const deleteProfile = jest.fn(), onError = jest.fn(), claimStuckAuthRecovery = jest.fn(() => true);
    const host = {
      config: {sessionId:'saved', preserveProfile:true, browserProfileManager:{deleteProfile}},
      getCallbacks: () => ({onError, claimStuckAuthRecovery}), setStatus: jest.fn(),
    } as unknown as WwebjsStuckAuthHost;
    await new WwebjsStuckAuth(host).recoverFromStuckAuth();
    expect(claimStuckAuthRecovery).not.toHaveBeenCalled();
    expect(deleteProfile).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('preserved'));
  });

  it('preserves the entire profile and stops the managed process instead of auto-resetting', async () => {
    const client = new EventEmitter() as unknown as Client;
    const deleteProfile = jest.fn();
    const stop = jest.fn(async () => undefined);
    const complete = jest.fn(async () => undefined);
    const onError = jest.fn();
    const setStatus = jest.fn();
    const host = {
      logger: { error: jest.fn() },
      config: { sessionId: 'session', managedCdp: { reference: { providerId: 'obscura' } },
        browserProfileManager: { deleteProfile } },
      getClient: () => client, setClient: jest.fn(), setStatus,
      getCallbacks: () => ({ claimStuckAuthRecovery: () => true, onError,
        onCredentialTeardownStarted: (work: Promise<void>) => { void work.catch(() => undefined); } }),
      beginProfileReset: jest.fn(), stopClientForProfileReset: stop, completeProfileReset: complete,
    } as unknown as WwebjsStuckAuthHost;
    await new WwebjsStuckAuth(host).recoverFromStuckAuth();
    expect(deleteProfile).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledWith(client);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(setStatus).toHaveBeenCalledWith(EngineStatus.FAILED);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('profile was preserved'));
  });
});
