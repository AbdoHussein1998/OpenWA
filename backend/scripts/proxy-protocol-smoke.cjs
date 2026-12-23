// Run with --network none and a disposable test CA. No external hosts are contacted.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { Resolver } = require('node:dns/promises');
const net = require('node:net');
const tls = require('node:tls');
const https = require('node:https');
const { probeProxy } = require('../dist/modules/proxy/proxy-probe.transport');
const { configuredNetwork } = require('../dist/modules/proxy/proxy-configuration.policy');

assert.ok(Object.values(require('node:os').networkInterfaces()).flat().every(i => i.internal));
const options = { key: readFileSync('/tmp/fixture.key'), cert: readFileSync('/tmp/fixture.crt') };
const origin = https.createServer(options, (req, res) => res.end('203.0.113.10'));
// Only the tunnel destination field uses this fixture value. The proxy never dials it.
Resolver.prototype.resolve4 = async () => ['1.1.1.1'];
Resolver.prototype.resolve6 = async () => [];

async function check(protocol, authenticated) {
  const credentials = authenticated ? {username:'test',password:'fixture'} : undefined;
  const accept = socket => {
    function tunnel(reply) {
      socket.write(reply);
      origin.emit('connection',socket);
    }
    socket.once('data', first => {
      if (protocol === 'socks4') {
        assert.deepEqual([...first],[4,1,1,187,1,1,1,1,0]);
        tunnel(Buffer.from([0,90,0,0,0,0,0,0]));
      } else if (protocol === 'socks5') {
        const method = authenticated ? 2 : 0;
        assert.deepEqual([...first],[5,1,method]);
        socket.write(Buffer.from([5,method]));
        const connect = request => {
          assert.deepEqual([...request],[5,1,0,1,1,1,1,1,1,187]);
          tunnel(Buffer.from([5,0,0,1,0,0,0,0,0,0]));
        };
        if (!authenticated) socket.once('data',connect);
        else socket.once('data',auth => {
          assert.deepEqual(auth,Buffer.concat([Buffer.from([1,4]),Buffer.from('test'),Buffer.from([7]),Buffer.from('fixture')]));
          socket.write(Buffer.from([1,0]));
          socket.once('data',connect);
        });
      } else {
        const request = first.toString();
        assert.ok(request.startsWith('CONNECT fixture.example:443 HTTP/1.1'));
        assert.equal(request.includes('Proxy-Authorization: Basic dGVzdDpmaXh0dXJl'),authenticated);
        tunnel('HTTP/1.1 200 Connection Established\r\n\r\n');
      }
    });
  };
  const proxy = protocol === 'https' ? tls.createServer(options,accept) : net.createServer(accept);
  proxy.listen(0,'127.0.0.1');
  await once(proxy,'listening');
  try {
    const route = configuredNetwork(protocol,'127.0.0.1',proxy.address().port,credentials);
    const result = await probeProxy(route,new URL('https://fixture.example/'),new Set(['127.0.0.1']));
    assert.equal(result.ok,true,JSON.stringify(result));
    assert.equal(result.ip,'203.0.113.10');
    console.log(protocol,authenticated ? 'authenticated' : 'anonymous','passed');
  } finally { proxy.close(); }
}

(async()=>{
  for (const protocol of ['http','https','socks4','socks5']) {
    await check(protocol,false);
    if (protocol !== 'socks4') await check(protocol,true);
  }
})().catch(error=>{console.error(error); process.exitCode=1;});
