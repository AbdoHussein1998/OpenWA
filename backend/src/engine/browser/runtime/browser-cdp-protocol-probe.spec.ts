import * as assert from 'node:assert/strict';
import { probeOwnedCdpProtocol } from './browser-cdp-protocol-probe';
import type { NativePrivateCdpTransport } from './browser-native-private-cdp-transport';
import { BrowserCdpCapabilityProbe } from '../compatibility/browser-cdp-capability-probe';

/** Scripted CDP peer: exercises application protocol, not a real browser. */
class ProtocolPeer implements NativePrivateCdpTransport {
  onmessage?: (message: string) => void;
  onclose?: () => void;
  closed = false;
  methods: string[] = [];
  send(message: string) {
    const {id, method, sessionId} = JSON.parse(message);
    this.methods.push(method);
    const results: Record<string, unknown> = {
      'Browser.getVersion': {product:'Scripted test peer'},
      'Target.createTarget': {targetId:'target'},
      'Target.attachToTarget': {sessionId:'session'},
      'Runtime.evaluate': {result:{value:2}},
      'Page.navigate': {},
      'Target.closeTarget': {success:true},
    };
    this.onmessage?.(JSON.stringify({id, ...(sessionId ? {sessionId} : {}), result:results[method]}));
  }
  close() { if (!this.closed) { this.closed = true; this.onclose?.(); } }
}

describe('protected protocol smoke probe', () => {
  it('requires ownership checks before accepting a protected transport', async () => {
    const peer = new ProtocolPeer();
    await assert.rejects(probeOwnedCdpProtocol(peer), /OWNERSHIP_CHECK_REQUIRED/);
    await assert.rejects(new BrowserCdpCapabilityProbe().check(peer), /OWNERSHIP_CHECK_REQUIRED/);
    assert.equal(peer.methods.length,0);
    assert.equal(peer.closed,false); // ownership has not transferred to a client
  });
  it('runs all protocol operations on one transport, then closes it', async () => {
    const peer = new ProtocolPeer(); let checks = 0;
    const result = await probeOwnedCdpProtocol(peer, 1000, async () => { checks++; });
    assert.deepEqual(result,{browserVersion:'Scripted test peer', targetCreated:true, pageEvaluation:true,
      navigation:true, targetClosed:true});
    assert.deepEqual(peer.methods,['Browser.getVersion','Target.createTarget','Target.attachToTarget',
      'Runtime.evaluate','Page.navigate','Target.closeTarget']);
    assert.equal(checks,3);
    assert.equal(peer.closed,true);
  });
  it('rejects lost ownership after protocol verification and closes the transport', async () => {
    const peer = new ProtocolPeer(); let checks = 0;
    await assert.rejects(probeOwnedCdpProtocol(peer, 1000, async () => {
      if (++checks === 3) throw Error('OWNERSHIP_LOST');
    }), /OWNERSHIP_LOST/);
    assert.equal(peer.closed,true);
  });
});
