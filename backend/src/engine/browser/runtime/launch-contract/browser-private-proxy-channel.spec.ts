import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { proxyChannelStdio, sendPrivateProxyConfiguration, validatePrivateProxy } from './browser-private-proxy-channel';

describe('private proxy adapter channel', () => {
  it('never accepts arbitrary schemes, fragments, paths or missing remote-DNS controls', () => {
    assert.throws(() => validatePrivateProxy({ url: 'http://proxy.test/path', type: 'http' }),
      (error: any) => error.code === 'PROXY_CONFIGURATION_INVALID');
    assert.throws(() => validatePrivateProxy({ url: 'http://proxy.test:8080/#x', type: 'http' }),
      (error: any) => error.code === 'PROXY_CONFIGURATION_INVALID');
    assert.throws(() => validatePrivateProxy({ url: 'socks4://proxy.test:1080', type: 'socks5' }),
      (error: any) => error.code === 'PROXY_CONFIGURATION_INVALID');
    assert.equal(validatePrivateProxy({ url: 'socks5://alice:secret@proxy.test:1080', type: 'socks5' }).dns, 'proxy-only');
  });
  it('acknowledges through a private inherited descriptor instead of CLI or environment', async () => {
    const script = `
      const fs=require('fs'),crypto=require('crypto');
      let data=''; const f=fs.createReadStream(null,{fd:3,autoClose:false});
      f.on('data',v=>{data+=v; if(data.includes('\\n')){
        const c=JSON.parse(data.trim());
        const tag=crypto.createHmac('sha256', Buffer.from(c.acknowledgementKey,'hex'))
          .update('openwa-proxy-config-v1:'+c.challenge).digest('hex');
        fs.writeSync(4,tag+'\\n');
      }});
    `;
    const child = spawn(process.execPath, ['-e', script], { stdio: [...proxyChannelStdio()] });
    try {
      await sendPrivateProxyConfiguration(child,
        { url: 'http://user:password@proxy.example:3128', type: 'http' });
      assert.equal(child.spawnargs.join(' ').includes('password'), false);
      assert.equal(JSON.stringify(child.spawnargs).includes('proxy.example'), false);
    } finally { child.kill(); }
  });
  it('rejects a forged adapter acknowledgement', async () => {
    const child = spawn(process.execPath, ['-e',
      "require('fs').writeSync(4,'0'.repeat(64)+'\\n');setTimeout(()=>{},300)"] ,
      { stdio: [...proxyChannelStdio()] });
    try {
      await assert.rejects(sendPrivateProxyConfiguration(child,
        { url: 'http://proxy.example:8080', type: 'http' }),
        (error: any) => error.code === 'PROXY_CHANNEL_BAD_ACK');
    } finally { child.kill(); }
  });
});
