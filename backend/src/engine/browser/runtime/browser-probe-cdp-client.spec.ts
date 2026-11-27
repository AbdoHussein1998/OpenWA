import { strict as assert } from 'node:assert';
import { BrowserProbeCdpClient } from './browser-probe-cdp-client';

class Socket extends EventTarget {
  readyState = 0;
  last = '';
  closes = 0;
  send(data: string) { this.last = data; }
  close() { this.closes++; this.readyState = 3; this.dispatchEvent(new Event('close')); }
  open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
  message(data: unknown) { this.dispatchEvent(new MessageEvent('message', { data })); }
}
const endpoint = 'ws://127.0.0.1:12345/devtools/browser/fixture';
function setup(timeout = 500) {
  const socket = new Socket();
  const client = new BrowserProbeCdpClient(endpoint, timeout, () => socket as unknown as WebSocket);
  return {socket, client};
}
async function connected() { const s = setup(); const ready = s.client.connect(); s.socket.open(); await ready; return s; }

describe('bounded probe CDP transport', () => {
  it('does not open an external endpoint', () => {
    assert.throws(() => new BrowserProbeCdpClient('ws://example.com:12345/devtools/browser/fixture', 500, () => { throw new Error('must not open'); }), /CDP_UNAVAILABLE/);
  });
  it('accepts only the expected flattened session reply and ignores notifications', async () => {
    const {socket, client} = await connected();
    const result = client.execute('Runtime.evaluate', {}, 'session');
    socket.message(JSON.stringify({method: 'Page.loadEventFired', sessionId: 'session'}));
    socket.message(JSON.stringify({id: 1, sessionId: 'session', result: {value: 2}}));
    assert.deepEqual(await result, {value: 2});
    client.close(); assert.equal(socket.closes, 1);
  });
  it('rejects wrong-session replies and closes the socket', async () => {
    const {socket, client} = await connected();
    const result = client.execute('Runtime.evaluate', {}, 'session');
    socket.message(JSON.stringify({id:1, sessionId:'foreign', result:{value:2}}));
    await assert.rejects(result, /REPLY_MISMATCH/); assert.equal(socket.closes,1);
  });
  it('rejects oversized UTF-8 messages before JSON parsing', async () => {
    const {socket, client} = await connected();
    const result = client.execute('Browser.getVersion');
    socket.message(JSON.stringify({id:1,result:{value:'é'.repeat(40_000)}}));
    await assert.rejects(result, /MESSAGE_INVALID/); assert.equal(socket.closes,1);
  });
  it('rejects non-object results', async () => {
    const {socket, client} = await connected();
    const result = client.execute('Browser.getVersion'); socket.message('{"id":1,"result":[]}');
    await assert.rejects(result, /COMMAND_FAILED/);
  });
  it('rejects concurrent commands without losing the first request', async () => {
    const {socket, client} = await connected();
    const result = client.execute('Browser.getVersion');
    await assert.rejects(client.execute('Browser.getVersion'), /CONCURRENT_COMMAND/);
    socket.message('{"id":1,"result":{}}'); await result; client.close();
  });
  it('rejects pending operations immediately on close', async () => {
    const {client} = await connected(); const result = client.execute('Browser.getVersion'); client.close();
    await assert.rejects(result, /DISCONNECTED/);
  });
  it('closes an unfinished handshake on timeout', async () => {
    const {socket, client} = setup(); await assert.rejects(client.connect(), /CONNECT_TIMEOUT/); assert.equal(socket.closes,1);
  });
  it('enforces a command deadline even if no response arrives', async () => {
    const {socket, client} = await connected(); await assert.rejects(client.execute('Browser.getVersion'), /COMMAND_TIMEOUT/); assert.equal(socket.closes,1);
  });
});

class PrivateTransport {
  onmessage?: (message: string) => void;
  onclose?: () => void;
  last = '';
  closes = 0;
  send(message: string) { this.last = message; }
  close() { if (++this.closes === 1) this.onclose?.(); }
  reply(value: unknown) { this.onmessage?.(JSON.stringify(value)); }
}

describe('protected CDP probe connection', () => {
  it('uses the supplied transport without dialing a URL', async () => {
    const transport = new PrivateTransport();
    const client = new BrowserProbeCdpClient(transport, 500, () => { throw Error('unexpected dial'); });
    await client.connect();
    const result = client.execute('Runtime.evaluate', {}, 'session');
    assert.deepEqual(JSON.parse(transport.last), {id:1, method:'Runtime.evaluate', params:{}, sessionId:'session'});
    transport.reply({method:'Page.loadEventFired', sessionId:'session'});
    transport.reply({id:1, sessionId:'session', result:{value:2}});
    assert.deepEqual(await result, {value:2});
    client.close(); client.close(); assert.equal(transport.closes,1);
  });
  it('refuses to take over a used or already claimed transport', async () => {
    const transport = new PrivateTransport();
    const client = new BrowserProbeCdpClient(transport, 500);
    assert.throws(() => new BrowserProbeCdpClient(transport, 500), /TRANSPORT_IN_USE/);
    client.close();
    transport.onmessage = undefined; transport.onclose = undefined;
    assert.throws(() => new BrowserProbeCdpClient(transport, 500), /TRANSPORT_IN_USE/);
    const other = new PrivateTransport(); other.onmessage = () => undefined;
    assert.throws(() => new BrowserProbeCdpClient(other, 500), /TRANSPORT_IN_USE/);
    assert.equal(other.closes,0);
  });
  it('rejects a wrong-session response and closes the protected connection', async () => {
    const transport = new PrivateTransport();
    const client = new BrowserProbeCdpClient(transport, 500);
    const pending = client.execute('Runtime.evaluate', {}, 'expected');
    transport.reply({id:1,sessionId:'foreign',result:{value:2}});
    await assert.rejects(pending,/REPLY_MISMATCH/);
    assert.equal(transport.closes,1);
  });
  it('rejects a pending command on transport disconnect', async () => {
    const transport = new PrivateTransport();
    const client = new BrowserProbeCdpClient(transport, 500);
    const pending = client.execute('Browser.getVersion');
    transport.onclose?.();
    await assert.rejects(pending,/DISCONNECTED/);
    await assert.rejects(client.connect(),/DISCONNECTED/);
    assert.equal(transport.closes,1);
  });
  it('rejects oversized protected replies', async () => {
    const transport = new PrivateTransport();
    const client = new BrowserProbeCdpClient(transport, 500);
    const pending = client.execute('Browser.getVersion');
    transport.reply({id:1,result:{value:'é'.repeat(40_000)}});
    await assert.rejects(pending,/MESSAGE_INVALID/);
    assert.equal(transport.closes,1);
  });
  it('enforces protected command timeouts', async () => {
    const transport = new PrivateTransport();
    const client = new BrowserProbeCdpClient(transport, 500);
    await assert.rejects(client.execute('Browser.getVersion'),/COMMAND_TIMEOUT/);
    assert.equal(transport.closes,1);
  });
});
