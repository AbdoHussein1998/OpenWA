import { strict as assert } from 'node:assert';
import { normalizeLegacyNetwork } from '../network/effective-network-config';
import { BrowserRuntimeCoordinator } from './browser-runtime-coordinator';
import { ChromiumRuntimeProvider } from './providers/chromium-direct/chromium-runtime.provider';

const runtime = () => new BrowserRuntimeCoordinator(new ChromiumRuntimeProvider({type:'brave',
  resolveExecutablePath: async () => '/trusted/brave', getBrowserSpecificArgs: () => [], matchesExecutable: () => true},
  {displayName:'Brave', source:'built-in'}));
const input = { sessionId:'route-test', profilePath:'/profile', leaseToken:'lease', headless:true,
  configuredArgs: [] as string[], executable:{executablePath:'/trusted/brave', strictExecutablePath:true} };

describe('explicit Chromium network intent', () => {
  it('does not inherit a system proxy for explicit direct mode', async () => {
    const plan = await runtime().prepareDirectLaunch({...input, network:normalizeLegacyNetwork({})});
    assert.ok(plan.puppeteer.args.includes('--no-proxy-server'));
  });
  it('adds credential-free proxy and bypass/UDP hardening flags', async () => {
    const plan = await runtime().prepareDirectLaunch({...input, network:normalizeLegacyNetwork({proxyUrl:'http://u:secret@proxy:8080'})});
    for (const flag of ['--proxy-server=http://proxy:8080','--proxy-bypass-list=<-loopback>', '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'])
      assert.ok(plan.puppeteer.args.includes(flag));
    assert.ok(!plan.puppeteer.args.join(' ').includes('secret'));
  });
  it('rejects competing route hardening flags', async () => {
    await assert.rejects(runtime().prepareDirectLaunch({...input, configuredArgs:['--enable-quic'], network:normalizeLegacyNetwork({proxyUrl:'http://proxy:8080'})}), /PROXY_ROUTING_UNSUPPORTED/);
  });
  it.each(['--', '-proxy-server=http://other', '/PROXY-PAC-URL=http://other', '-enable-quic', '/FORCE-WEBRTC-IP-HANDLING-POLICY=default'])('refuses alternative switch spellings and terminators: %s', async arg => {
    await assert.rejects(runtime().prepareDirectLaunch({...input, configuredArgs:[arg], network:normalizeLegacyNetwork({proxyUrl:'http://proxy:8080'})}), /PROXY_ROUTING_UNSUPPORTED/);
  });
  it('refuses a switch terminator for explicit direct mode too', async () => {
    await assert.rejects(runtime().prepareDirectLaunch({...input, configuredArgs:['--'], network:normalizeLegacyNetwork({})}), /PROXY_ROUTING_UNSUPPORTED/);
  });
  it('retains historical arguments when network intent is unspecified', async () => {
    const plan = await runtime().prepareDirectLaunch(input); assert.ok(!plan.puppeteer.args.includes('--no-proxy-server'));
  });
});
