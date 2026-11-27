import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { BrowserInstalledProfileLeaseManager } from './browser-installed-profile-lease';
import { BrowserIsolatedVolumeAllocator } from './browser-isolated-volume-allocator';
import { NativeSupervisorControl } from '../platform/native-supervisor-control';
import { exerciseNativeV3LaunchLifecycle, type NativeV3LaunchRequest } from './browser-native-v3-launch-lifecycle';
import type { InstalledBrowserReference } from '../package-store/browser-package-metadata';

const ref: InstalledBrowserReference = { origin: 'installed-package', providerId: 'fixture', version: '1.0.0', artifactSha256: 'a'.repeat(64) };
const binding = { manifestSha256: 'b'.repeat(64), entrypointSha256: 'c'.repeat(64), proxyMode: 'none' as const };
async function fixture(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'v3-lifecycle-'));
  const f = await setup(root);
  try { await run(f); }
  finally {
    for (const child of f.children) if (child.exitCode === null && child.signalCode === null) child.kill();
    fs.rmSync(root,{recursive:true,force:true});
  }
}
async function setup(root: string) {
  const manager = new BrowserInstalledProfileLeaseManager(new BrowserIsolatedVolumeAllocator(root));
  const lease = await manager.acquire('one',ref);
  const attempt = await lease.markNativeV3LaunchStarting(binding);
  const reservation = { attempt, lease, executablePath: '/not-executed', executionAuthorized: false as const };
  const children: ChildProcessWithoutNullStreams[] = [];
  const marker = path.join(lease.leasePath,'launch.json');
  const open = async (req: NativeV3LaunchRequest, mode: 'ok'|'wrong'|'exit' = 'ok') => {
    const digest = JSON.stringify(req.bindingSha256);
    const stopDigest = mode === 'wrong' ? JSON.stringify('d'.repeat(64)) : digest;
    const child = spawn(process.execPath, ['-e', `
      console.log(JSON.stringify({state:'started',pid:123,bindingSha256:${digest}}));
      const rl=require('node:readline').createInterface({input:process.stdin});
      rl.on('line',line=>{if(line==='stop'){
        console.log(JSON.stringify({state:'stopped',bindingSha256:${stopDigest}}));
        rl.close();process.exitCode=${mode === 'exit' ? 1 : 0};
      }});`], {stdio:['pipe','pipe','pipe']});
    children.push(child);
    return new NativeSupervisorControl(child,3000,req.bindingSha256);
  };
  return { manager, lease, attempt, reservation, children, marker, open };
}
describe('V3 application lifecycle (synthetic scopes only)', () => {
  it('binds request to exact reservation and releases only after acknowledged clean exit', () => fixture(async f => {
    const lifecycle = await exerciseNativeV3LaunchLifecycle(f.reservation,{open: async req => {
      assert.equal(req.identity.attemptId,f.attempt.attemptId);
      assert.equal(req.identity.artifactSha256,ref.artifactSha256);
      assert.equal(req.identity.ownerToken,f.lease.ownerToken);
      assert.equal(req.identity.entrypointSha256,binding.entrypointSha256);
      return f.open(req);
    }});
    assert.equal(lifecycle.executionAuthorized,false);
    assert.ok(fs.existsSync(f.marker));
    const stopped = lifecycle.stopAndRelease();
    assert.equal(stopped,lifecycle.stopAndRelease());
    await stopped;
    assert.equal(fs.existsSync(f.lease.leasePath),false);
    await (await f.manager.acquire('one',ref)).releaseIfNoLaunch();
  }));
  it('does not dispatch the same attempt twice', () => fixture(async f => {
    let opened=0;
    const port = {open: async (req: NativeV3LaunchRequest) => { opened++;return f.open(req); }};
    const results = await Promise.allSettled([exerciseNativeV3LaunchLifecycle(f.reservation,port),exerciseNativeV3LaunchLifecycle(f.reservation,port)]);
    assert.equal(opened,1);
    assert.equal(results.filter(r=>r.status==='rejected').length,1);
    for (const r of results) if (r.status==='fulfilled') await r.value.stopAndRelease();
  }));
  it('retains ownership when dispatch throws', () => fixture(async f => {
    await assert.rejects(exerciseNativeV3LaunchLifecycle(f.reservation,{open:async()=>{throw Error('lost IPC');}}),/lost IPC/);
    await assert.rejects(f.manager.acquire('one',ref),/LEASE_BUSY/);
    await assert.rejects(f.lease.releaseIfNoLaunch(),/LAUNCH_OUTCOME_UNVERIFIED/);
    assert.ok(fs.existsSync(f.marker));
  }));
  for (const mode of ['wrong','exit'] as const) it(`retains ownership on ${mode} stop`,()=>fixture(async f=>{
    const lifecycle=await exerciseNativeV3LaunchLifecycle(f.reservation,{open:req=>f.open(req,mode)});
    await assert.rejects(lifecycle.stopAndRelease());
    assert.ok(fs.existsSync(f.marker));
    await assert.rejects(f.manager.acquire('one',ref),/LEASE_BUSY/);
  }));
  it('closes mismatched control channels without releasing the reservation', () => fixture(async f => {
    const otherBinding = 'f'.repeat(64);
    await assert.rejects(exerciseNativeV3LaunchLifecycle(f.reservation, {
      open: async req => f.open({ ...req, bindingSha256: otherBinding }),
    }), /CONTROL_BINDING_MISMATCH/);
    assert.equal(f.children[0].stdin.writableEnded, true);
    assert.ok(fs.existsSync(f.marker));
    await assert.rejects(f.manager.acquire('one', ref), /LEASE_BUSY/);
  }));
  it('generic stop cannot clear a native marker',()=>fixture(async f=>{
    let called=false;
    await assert.rejects(f.lease.releaseAfterVerifiedStop(async()=>{called=true;}),/ATTEMPT_BOUND_STOP_REQUIRED/);
    await assert.rejects(f.lease.confirmAttemptStopped(async()=>{called=true;}),/ATTEMPT_BOUND_STOP_REQUIRED/);
    assert.equal(called,false);
    assert.ok(fs.existsSync(f.marker));
  }));
  it('stale attempt cannot clear a subsequent attempt on the same lease',()=>fixture(async f=>{
    await f.attempt.confirmStopped(async()=>undefined); // synthetic, never spawned
    const newer=await f.lease.markNativeV3LaunchStarting(binding);
    let called=false;
    await assert.rejects(f.attempt.releaseAfterVerifiedStop(async()=>{called=true;}),/LAUNCH_MARKER_CHANGED/);
    assert.equal(called,false);
    await newer.assertCurrent();
    await newer.releaseAfterVerifiedStop(async()=>undefined);
  }));
  it('does not join unrelated concurrent no-launch and native stop operations',()=>fixture(async f=>{
    let finish!:()=>void;
    const pending=f.attempt.releaseAfterVerifiedStop(()=>new Promise<void>(resolve=>{finish=resolve;}));
    await assert.rejects(f.lease.releaseIfNoLaunch(),/CLOSE_IN_PROGRESS/);
    assert.ok(fs.existsSync(f.marker));
    await new Promise(resolve=>setImmediate(resolve));
    finish(); await pending;
  }));
  it('preserves a modified journal even when its owned synthetic process stops',()=>fixture(async f=>{
    const lifecycle=await exerciseNativeV3LaunchLifecycle(f.reservation,{open:req=>f.open(req)});
    const record=JSON.parse(fs.readFileSync(f.marker,'utf8'));
    fs.writeFileSync(f.marker,JSON.stringify({...record,entrypointSha256:'d'.repeat(64)}));
    await assert.rejects(lifecycle.stopAndRelease(),/LAUNCH_MARKER_CHANGED/);
    assert.ok(fs.existsSync(f.marker));
    assert.equal(f.children[0].exitCode,0);
  }));
});

// Operator opt-in with a locally compiled, trusted Go TEST binary only.
// This test exercises real inherited pipes across languages, but the Go scope
// is synthetic: it never launches a native child, browser or package payload.
if (process.env.OPENWA_TEST_BOUND_PROTOCOL_BINARY) {
  it('correlates the application lease with the Go bound control protocol', () => fixture(async f => {
    const executable = process.env.OPENWA_TEST_BOUND_PROTOCOL_BINARY!;
    assert.ok(path.isAbsolute(executable));
    const lifecycle = await exerciseNativeV3LaunchLifecycle(f.reservation, {open: async req => {
      const child = spawn(executable, ['-test.run=^TestBoundPrivatePipeProtocolFixture$'], {
        env: { ...process.env, OPENWA_TEST_BOUND_PROTOCOL_DIGEST: req.bindingSha256 },
        stdio: ['pipe','pipe','pipe'],
      });
      f.children.push(child);
      return new NativeSupervisorControl(child, 3000, req.bindingSha256);
    }});
    assert.equal(lifecycle.diagnosticPid, 123);
    await lifecycle.stopAndRelease();
    assert.equal(fs.existsSync(f.lease.leasePath), false);
  }));
}
