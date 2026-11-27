import * as assert from 'node:assert/strict';
import { probeDurableBrowserProfile } from './browser-persistence-staging';

describe('staging persistence check safety boundary', () => {
  it('requires two stopped browser generations and never asserts WhatsApp readiness', async () => {
    let starts = 0;
    let stops = 0;
    let phases = 0;
    const result = await probeDurableBrowserProfile({
      openSameProfile: async () => {
        starts++;
        return { browserWSEndpoint: 'ws://127.0.0.1:1234/devtools/browser/test',
          assertCdpOwned: async () => undefined, stopAndVerify: async () => { stops++; } };
      },
    }, {
      connect: async () => ({
        newPage: async () => ({
          goto: async () => undefined,
          evaluate: async () => (++phases === 1 ? true : {
            indexedDbIndexesAndTransactions: true, cookieRestored: true,
            localStorageRestored: true, serviceWorkerRestored: true,
          }) as never,
          close: async () => undefined,
        }),
        disconnect: async () => undefined,
      }),
    });
    assert.equal(starts, 2);
    assert.equal(stops, 2);
    assert.equal(result.whatsappAuthenticationTested, false);
    assert.equal(result.kind, 'local-persistence-only');
  });
  it('does not claim success when a supervised stop fails', async () => {
    await assert.rejects(probeDurableBrowserProfile({
      openSameProfile: async () => ({ browserWSEndpoint: 'ws://127.0.0.1:1234/devtools/browser/test',
        assertCdpOwned: async () => undefined, stopAndVerify: async () => { throw new Error('still alive'); } }),
    }, {
      connect: async () => ({ newPage: async () => ({ goto: async () => undefined,
        evaluate: async () => true as never, close: async () => undefined }),
        disconnect: async () => undefined }),
    }), (error: any) => error.message === 'STAGING_PROCESS_STOP_UNVERIFIED');
  });
  it('still stops the owned runtime when closing the page throws', async () => {
    let stops = 0;
    let disconnects = 0;
    await assert.rejects(probeDurableBrowserProfile({openSameProfile: async () => ({
      browserWSEndpoint:'ws://127.0.0.1:1234/devtools/browser/test', assertCdpOwned: async () => undefined,
      stopAndVerify: async () => {stops++;},
    })}, {connect: async () => ({newPage: async () => ({goto: async () => undefined,
      evaluate: async () => true as never, close: async () => {throw new Error('close failure');}}),
      disconnect: async () => {disconnects++;}})}), /STAGING_PAGE_CLEANUP_FAILED/);
    assert.equal(stops, 1); assert.equal(disconnects, 1);
  });
  it('does not connect or relaunch when owned CDP identity is not proven', async () => {
    let connections = 0;
    let stops = 0;
    await assert.rejects(probeDurableBrowserProfile({openSameProfile: async () => ({
      browserWSEndpoint:'ws://127.0.0.1:1234/devtools/browser/test', assertCdpOwned: async () => {throw new Error('ownership lost');},
      stopAndVerify: async () => {stops++;},
    })}, {connect: async () => {connections++; throw new Error('unexpected connect');}}), /ownership lost/);
    assert.equal(connections, 0); assert.equal(stops, 1);
  });
});
