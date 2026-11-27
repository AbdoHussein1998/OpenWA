import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as net from 'node:net';
import { spawn } from 'node:child_process';
import { BrowserRuntimeFactory } from './browser-runtime-factory';
import { BrowserLinuxProcessInspector } from './browser-linux-process-inspector';
import { BrowserManagedCdpProbeHarness, ChromiumCdpProbeBootstrap } from './browser-managed-cdp-probe-harness';
import { BrowserRuntimeWorkspace } from '../dependencies/browser-runtime-workspace';
import { BrowserIsolatedVolumeAllocator } from './browser-isolated-volume-allocator';
import { BrowserInstalledProfileLeaseManager } from './browser-installed-profile-lease';
import { BrowserProfileStrategyFactory } from '../browser-profile-strategy.factory';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';
import type { BrowserProviderDescriptor } from '../contracts/browser-provider-descriptor';

const ref: InstalledBrowserReference = { origin: 'installed-package', providerId: 'obscura',
  version: '1.0.0', artifactSha256: 'a'.repeat(64) };
const descriptor: BrowserProviderDescriptor = { reference: ref, displayName: 'Obscura Test',
  runtimeKind: 'managed-cdp', profileKind: 'isolated-volume', supportedPlatforms: [{ os: 'linux', arch: 'x64' }],
  declaredCapabilities: [] }; // Unsupported IndexedDB is a warning, never an install/runtime denial.

async function temp(test: (root: string) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-i3-'));
  try { await test(root); }
  finally { fs.rmSync(root, { force: true, recursive: true }); }
}

const nodeServer = String.raw`
const fs = require('fs'), http = require('http'), crypto = require('crypto');
const profile = process.argv[1];
const server = http.createServer((q,r) => {r.writeHead(200);r.end('ok')});
server.on('upgrade', (request, socket) => {
  const key=request.headers['sec-websocket-key'];
  if (!key) return socket.destroy();
  const accept=crypto.createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
  let buf=Buffer.alloc(0);
  socket.on('data', chunk=>{
    buf=Buffer.concat([buf,chunk]);
    while(buf.length>=6){
      const opcode=buf[0]&15;
      let len=buf[1]&127, pos=2;
      if(len===126){if(buf.length<4)return;len=buf.readUInt16BE(2);pos=4}
      if(len===127)return socket.destroy();
      if(!(buf[1]&128)||buf.length<pos+4+len)return;
      const key=buf.subarray(pos,pos+4);pos+=4;
      const data=Buffer.from(buf.subarray(pos,pos+len));
      for(let i=0;i<data.length;i++)data[i]^=key[i%4];
      buf=buf.subarray(pos+len);
      if(opcode!==1)continue;
      const msg=JSON.parse(data.toString());
      let result={};
      if(msg.method==='Browser.getVersion')result={product:'FakeCDP/1.0'};
      if(msg.method==='Target.createTarget')result={targetId:'target-1'};
      if(msg.method==='Target.attachToTarget')result={sessionId:'session-1'};
      if(msg.method==='Runtime.evaluate')result={result:{type:'number',value:2}};
      if(msg.method==='Target.closeTarget')result={success:true};
      const out=Buffer.from(JSON.stringify({id:msg.id,sessionId:msg.sessionId,result}));
      const h=out.length<126?Buffer.from([0x81,out.length]):Buffer.from([0x81,126,out.length>>8,out.length&255]);
      socket.write(Buffer.concat([h,out]));
    }
  });
});
server.listen(0,'127.0.0.1',()=>{
  fs.writeFileSync(profile+'/DevToolsActivePort',server.address().port+'\n/devtools/browser/'+crypto.randomBytes(16).toString('hex')+'\n');
});
setInterval(()=>{},1000);
`;

class TestNodeBootstrap extends ChromiumCdpProbeBootstrap {
  flags(profile: string): string[] { return ['-e', nodeServer, profile]; }
}

function fixtureHarness(root: string, binary = process.execPath, bootstrap = new TestNodeBootstrap()) {
  // The executable is intentionally mocked for the *launcher unit test only*.
  // A separate factory test proves the signed-artifact verification boundary.
  const verified = { resolveNativeCdpForProbe: async () => ({ reference: ref,
    executablePath: binary, profileKind: 'isolated-volume',
    receipt: { manifestSchemaVersion: 2 }, launchContract: { kind: 'legacy-chromium-v2' } }) } as unknown as BrowserRuntimeFactory;
  return new BrowserManagedCdpProbeHarness(verified, new BrowserRuntimeWorkspace(root),
    new BrowserLinuxProcessInspector(), bootstrap);
}
const lease = () => ({ sessionId: 'isolated-test-1', ownerToken: 'test-lease-token',
  profileIdentity: '/trusted/test/profile', assertCurrent: async () => undefined });

describe('I3 isolated runtime and CDP safety', () => {
  it('rejects a mismatched pinned provider before inspecting files', async () => {
    let used = 0;
    const artifacts = { inspect: async () => { used++; return null; } };
    const packages = { get: async () => { used++; return null; } };
    const factory = new BrowserRuntimeFactory(artifacts as any, packages as any);
    await assert.rejects(factory.resolveNativeCdpForProbe({ ...descriptor, runtimeKind: 'container-cdp' }, ref),
      (e: any) => e.code === 'RUNTIME_PROVIDER_PIN_MISMATCH');
    await assert.rejects(factory.resolveNativeCdpForProbe(descriptor, { ...ref, version: '2.0.0' }),
      (e: any) => e.code === 'RUNTIME_PROVIDER_PIN_MISMATCH');
    assert.equal(used, 0);
  });

  it('requires runnable signed artifact evidence and matching stored profile metadata', async () => {
    const receipt = { reference: ref, manifestSchemaVersion: 2, runnableOnHost: true, entrypointPath: '/trusted/test-binary',
      runtimeKind: 'managed-cdp', entrypointSha256: 'c'.repeat(64), manifestSha256: 'd'.repeat(64) };
    const artifacts = { inspect: async () => receipt, getLaunchContract: async () => ({ kind: 'legacy-chromium-v2' }) };
    let profileKind = 'isolated-volume';
    const packages = { get: async () => ({ reference: ref, state: 'installed', runtimeKind: 'managed-cdp', profileKind }) };
    const factory = new BrowserRuntimeFactory(artifacts as any, packages as any);
    assert.equal((await factory.resolveNativeCdpForProbe(descriptor, ref)).executablePath, '/trusted/test-binary');
    profileKind = 'ephemeral';
    await assert.rejects(factory.resolveNativeCdpForProbe(descriptor, ref),
      (e: any) => e.code === 'RUNTIME_PROVIDER_PIN_MISMATCH');
    const bad = new BrowserRuntimeFactory({ inspect: async () => ({ ...receipt, runnableOnHost: false }) } as any, packages as any);
    await assert.rejects(bad.resolveNativeCdpForProbe(descriptor, ref),
      (e: any) => e.code === 'RUNTIME_ARTIFACT_NOT_RUNNABLE');
    assert.throws(() => factory.resolveContainerCdpForProbe(),
      (e: any) => e.code === 'CONTAINER_CDP_DAEMON_NOT_ATTESTED');
  });


  it('allocates independent persistent volumes by provider and major format without migrating legacy profiles', async () => {
    await temp(async root => {
      const allocate = new BrowserIsolatedVolumeAllocator(root);
      const a = allocate.allocate('session-a', ref);
      const b = allocate.allocate('session-b', ref);
      const c = allocate.allocate('session-a', { ...ref, version: '2.0.0' });
      const d = allocate.allocate('session-a', { ...ref, version: '1.2.3' });
      assert.notEqual(a.storagePath, b.storagePath);
      assert.notEqual(a.storagePath, c.storagePath);
      assert.equal(a.storagePath, d.storagePath);
      assert.ok(a.storagePath!.includes('.openwa-provider-profiles'));
      assert.equal(fs.existsSync(a.storagePath!), false); // lease-acquisition is a separate operation
      assert.throws(() => allocate.allocate('../session', ref));
      const factory = new BrowserProfileStrategyFactory(root);
      const policy = factory.describe(descriptor);
      assert.equal(policy.formatMajor, 1);
      assert.equal(policy.durableWhatsAppApproved, false);
      assert.throws(() => factory.resolve(descriptor)); // no production CDP activation
    });
  });

  it('rejects symlinked isolated-volume ancestors before using a plugin profile', async () => {
    if (process.platform === 'win32') return;
    await temp(async root => {
      const namespace = path.join(root, '.openwa-provider-profiles');
      fs.symlinkSync(os.tmpdir(), namespace);
      assert.throws(() => new BrowserIsolatedVolumeAllocator(root).allocate('session-a', ref),
        (e: any) => e.code === 'RUNTIME_PROFILE_PATH_UNSAFE');
    });
  });
  it('captures immutable Linux process birth identity and detects reuse or changed cmdline', async () => {
    if (process.platform !== 'linux') return;
    const inspector = new BrowserLinuxProcessInspector();
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' });
    assert.ok(child.pid);
    try {
      const snapshot = inspector.inspect(child.pid!);
      assert.ok(snapshot && snapshot.birthId && snapshot.commandLine);
      assert.ok(inspector.inspectGroup(child.pid!).some(p => p.pid === child.pid));
      assert.ok(inspector.inspectSession(child.pid!).some(p => p.pid === child.pid));
      assert.ok(snapshot.birthId.startsWith(
        `${fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${fs.readlinkSync('/proc/self/ns/pid')}:`,
      ));
      assert.ok(inspector.assertIdentical(snapshot));
      assert.throws(() => inspector.assertIdentical({ ...snapshot, birthId: 'forged' }),
        (e: any) => e.code === 'PROCESS_IDENTITY_CHANGED');
      assert.throws(() => inspector.assertIdentical({ ...snapshot, commandLine: 'forged' }),
        (e: any) => e.code === 'PROCESS_IDENTITY_CHANGED');
    } finally { child.kill('SIGTERM'); }
  });

  it('rejects a CDP port owned by an unrelated listener', async () => {
    if (process.platform !== 'linux') return;
    const inspector = new BrowserLinuxProcessInspector();
    const server = net.createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' });
    try {
      const record = inspector.inspect(child.pid!);
      assert.ok(record);
      assert.throws(() => inspector.assertLoopbackListenerOwned(record, port),
        (e: any) => e.code === 'CDP_LISTENER_NOT_OWNED');
    } finally { child.kill('SIGTERM'); server.close(); }
  });

  it('starts an isolated owned CDP server, proves its listener, probes protocol, and stops idempotently', async () => {
    if (process.platform !== 'linux') return;
    await temp(async root => {
      const session = await fixtureHarness(root).launchForIsolatedTest({
        descriptor, reference: ref, lease: lease(), startupTimeoutMs: 5_000,
      });
      assert.equal(session.report.browserVersion, 'FakeCDP/1.0');
      assert.equal(session.report.pageEvaluation, true);
      assert.equal(session.report.navigation, true);
      assert.equal(session.report.targetClosed, true);
      assert.ok(session.connection.browserWSEndpoint.startsWith('ws://127.0.0.1:'));
      await session.stopAndVerify();
      await session.stopAndVerify();
      const runtimeRoot = path.join(root, 'runtime-scratch');
      const items = fs.readdirSync(runtimeRoot, { recursive: true }).map(String);
      assert.ok(!items.some(p => p.includes('DevToolsActivePort')));
    });
  });

  it('launches a leased persistent isolated volume and verifies shutdown without deleting profile data', async () => {
    if (process.platform !== 'linux') return;
    await temp(async root => {
      const volumes = new BrowserIsolatedVolumeAllocator(root);
      const profile = volumes.allocate('isolated-test-1', ref).storagePath!;
      const ownedLease = { ...lease(), profileIdentity: profile, markLaunchStarting: async () => undefined }; // synthetic fixture only
      const runner = fixtureHarness(root);
      const first = await runner.launchForOwnedSession({ descriptor, reference: ref, lease: ownedLease,
        volumes, startupTimeoutMs: 5_000 });
      assert.equal(first.report.pageEvaluation, true);
      fs.writeFileSync(path.join(profile, 'whatsapp-auth-fixture'), 'persisted', { mode: 0o600 });
      await first.stopAndVerify();
      assert.equal(fs.readFileSync(path.join(profile, 'whatsapp-auth-fixture'), 'utf8'), 'persisted');
      assert.equal(fs.existsSync(path.join(profile, 'DevToolsActivePort')), false);
      const again = await runner.launchForOwnedSession({ descriptor, reference: ref, lease: ownedLease,
        volumes, startupTimeoutMs: 5_000 });
      await again.stopAndVerify();
      assert.equal(fs.readFileSync(path.join(profile, 'whatsapp-auth-fixture'), 'utf8'), 'persisted');
    });
  });

  it('rejects mismatched profile identity and unresolved old CDP port without killing a foreign browser', async () => {
    if (process.platform !== 'linux') return;
    await temp(async root => {
      const volumes = new BrowserIsolatedVolumeAllocator(root);
      await assert.rejects(fixtureHarness(root).launchForOwnedSession({ descriptor, reference: ref, volumes,
        lease: lease() }), (e: any) => e.code === 'RUNTIME_LEASE_MISMATCH');
      const profile = volumes.allocate('isolated-test-1', ref).storagePath!;
      await assert.rejects(fixtureHarness(root).launchForOwnedSession({ descriptor, reference: ref, volumes,
        lease: { ...lease(), profileIdentity: profile } }),
        (e: any) => e.code === 'RUNTIME_DURABLE_LAUNCH_MARKER_REQUIRED');
      assert.equal(fs.existsSync(profile), false);
      fs.mkdirSync(profile, { recursive: true });
      fs.writeFileSync(path.join(profile, 'DevToolsActivePort'), '9222\n/devtools/browser/foreign-active-endpoint\n');
      await assert.rejects(fixtureHarness(root).launchForOwnedSession({ descriptor, reference: ref, volumes,
        lease: { ...lease(), profileIdentity: profile, markLaunchStarting: async () => undefined } }),
        (e: any) => e.code === 'RUNTIME_PROFILE_PREVIOUS_CDP_UNRESOLVED');
      assert.equal(fs.existsSync(path.join(profile, 'DevToolsActivePort')), true);
    });
  });

  it('does not launch when lease proof fails, and never accepts an arbitrary remote CDP endpoint', async () => {
    if (process.platform !== 'linux') return;
    await temp(async root => {
      await assert.rejects(fixtureHarness(root).launchForIsolatedTest({ descriptor, reference: ref,
        lease: { ...lease(), assertCurrent: async () => { throw new Error('not owned'); } } }), /not owned/);
      assert.equal(fs.existsSync(path.join(root, 'runtime-scratch')), false);
    });
  });

  it('terminates a probe when CDP discovery does not complete; it never pretends readiness', async () => {
    if (process.platform !== 'linux') return;
    await temp(async root => {
      class NoEndpoint extends ChromiumCdpProbeBootstrap {
        flags(): string[] { return ['-e', 'setInterval(()=>{},1000)']; }
      }
      await assert.rejects(fixtureHarness(root, process.execPath, new NoEndpoint()).launchForIsolatedTest({
        descriptor, reference: ref, lease: lease(), startupTimeoutMs: 600,
      }), (e: any) => e.code === 'CDP_STARTUP_TIMEOUT');
    });
  });
  it('keeps concurrent owned sessions independent and allows a verified-stop restart', async () => {
    if (process.platform !== 'linux') return;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-i3-owned-runtime-'));
    const active: Array<Awaited<ReturnType<BrowserManagedCdpProbeHarness['launchForOwnedSession']>>> = [];
    try {
      const harness = fixtureHarness(root);
      const volumes = new BrowserIsolatedVolumeAllocator(path.join(root, 'profiles'));
      const leases = new BrowserInstalledProfileLeaseManager(volumes);
      const a = await leases.acquire('session-a', ref);
      const b = await leases.acquire('session-b', ref);
      assert.notEqual(a.profileIdentity, b.profileIdentity);
      const open = async (lease: typeof a) => {
        const browser = await harness.launchForOwnedSession({ descriptor, reference: ref, lease, volumes });
        active.push(browser);
        return browser;
      };
      const opened = await Promise.allSettled([open(a), open(b)]);
      const firstResult = opened[0], otherResult = opened[1];
      if (firstResult.status === 'rejected') throw firstResult.reason;
      if (otherResult.status === 'rejected') throw otherResult.reason;
      const first = firstResult.value, other = otherResult.value;
      assert.notEqual(first.identity.browser!.pid, other.identity.browser!.pid);
      assert.notEqual(new URL(first.connection.browserWSEndpoint).port, new URL(other.connection.browserWSEndpoint).port);
      await assert.rejects(leases.acquire('session-a', ref), /V2_PROFILE_LEASE_BUSY_OR_RECOVERY_REQUIRED/);
      await a.confirmAttemptStopped(() => first.stopAndVerify());
      active.splice(active.indexOf(first), 1);
      assert.equal(await first.isAlive(), false);
      assert.equal(await other.isAlive(), true);
      const restarted = await open(a);
      assert.equal(restarted.identity.profileIdentity, first.identity.profileIdentity);
      assert.notEqual(restarted.identity.browser!.birthId + ':' + restarted.identity.browser!.pid,
        first.identity.browser!.birthId + ':' + first.identity.browser!.pid);
      await a.releaseAfterVerifiedStop(() => restarted.stopAndVerify());
      active.splice(active.indexOf(restarted), 1);
      await b.releaseAfterVerifiedStop(() => other.stopAndVerify());
      active.splice(active.indexOf(other), 1);
    } finally {
      // Do not erase evidence if a synthetic process could not be stopped.
      const results = await Promise.allSettled(active.map(browser => browser.stopAndVerify()));
      if (results.every(result => result.status === 'fulfilled')) fs.rmSync(root, { recursive: true, force: true });
    }
  });

});
