import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as path from 'node:path';
import { launchPinnedNativeFixture } from './native-supervisor-fixture-launcher';
import { NativeSupervisorControl } from './native-supervisor-control';
import { exerciseNativeSupervisorFixture } from './native-supervisor-fixture-control';

const script = (status: string, stop: string, exitCode = 0) => `
  console.log(JSON.stringify({state:'started',pid:123}));
  const rl=require('node:readline').createInterface({input:process.stdin});
  rl.on('line', line=>{
    if(line==='status') { ${status} }
    if(line==='stop') { ${stop}; rl.close(); process.exitCode=${exitCode}; }
  });`;
const owned = `console.log(JSON.stringify({state:'owned',pid:123}))`;
const stopped = `console.log(JSON.stringify({state:'stopped'}))`;
async function run(source: string, timeout = 3000) {
  const child = spawn(process.execPath, ['-e', source], {stdio:['pipe','pipe','pipe'], windowsHide:true});
  try { return await exerciseNativeSupervisorFixture(child, timeout); }
  finally {
    // Only these synthetic Node test processes are killed, never the Go fixture.
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}
describe('Phase 7C private fixture control', () => {
  it('requires status ownership, stopped acknowledgement and zero exit', async () => {
    assert.deepEqual(await run(script(owned, stopped)), {diagnosticPid:123});
  });
  it('rejects changed diagnostic identity', async () => {
    await assert.rejects(run(script(`console.log('{"state":"owned","pid":456}')`, stopped)), /PROTOCOL_INVALID/);
  });
  it('rejects stop acknowledgement followed by a failed process exit', async () => {
    await assert.rejects(run(script(owned, stopped, 1)), /RECOVERY_REQUIRED/);
  });
  it('rejects recovery-required instead of a successful stop', async () => {
    await assert.rejects(run(script(owned, `console.log('{"state":"recovery-required"}')`)), /RECOVERY_REQUIRED/);
  });
  it('bounds frame size', async () => {
    await assert.rejects(run(`console.log('x'.repeat(300))`), /PROTOCOL_INVALID/);
  });
  it('treats early clean exit as uncertain', async () => {
    await assert.rejects(run(`console.log('{"state":"started","pid":123}')`), /RECOVERY_REQUIRED/);
  });
  it('uses a bounded deadline when a helper fails to respond', async () => {
    await assert.rejects(run(`setInterval(()=>{},1000)`, 150), /RECOVERY_REQUIRED/);
  });
});

// Operator opt-in only; the normal suite never launches a native helper. The
// path must be a locally built trusted scope-fixture, not a browser artifact.
if (process.env.OPENWA_TEST_SCOPE_FIXTURE_PATH) {
  describe('Native scope-fixture IPC integration (dedicated host)', () => {
    it('exercises the real fixed fixture helper with private inherited pipes', async () => {
      const executable = process.env.OPENWA_TEST_SCOPE_FIXTURE_PATH!;
      assert.ok(path.isAbsolute(executable));
      const sha256 = process.env.OPENWA_TEST_SCOPE_FIXTURE_SHA256;
      assert.ok(sha256, 'Independently supplied trusted fixture SHA-256 required');
      const control = launchPinnedNativeFixture({ executablePath: executable, sha256 });
      await control.ready();
      const result = await control.status();
      await control.stopAndVerify();
      assert.ok(result.diagnosticPid > 0);
    }, 20_000);
  });
}


describe('Reusable native lifecycle control', () => {
  it('supports repeated ownership checks and idempotent stop', async () => {
    const child = spawn(process.execPath, ['-e', script(owned, stopped)], { stdio: ['pipe','pipe','pipe'] });
    try {
      const control = new NativeSupervisorControl(child, 3000);
      assert.deepEqual(await control.ready(), { diagnosticPid: 123 });
      assert.deepEqual(await control.status(), { diagnosticPid: 123 });
      assert.deepEqual(await control.status(), { diagnosticPid: 123 });
      const stop = control.stopAndVerify();
      assert.equal(control.stopAndVerify(), stop);
      await stop;
      await assert.rejects(control.status(), /BUSY_OR_STOPPED/);
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
  });
  it('retains failure after unexpected exit during idle', async () => {
    const child = spawn(process.execPath, ['-e', `console.log('{"state":"started","pid":123}');setTimeout(()=>{},100)`], {stdio:['pipe','pipe','pipe']});
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    const control = new NativeSupervisorControl(child, 3000);
    await control.ready(); await closed;
    await assert.rejects(control.status(), /RECOVERY_REQUIRED/);
    await assert.rejects(control.stopAndVerify(), /RECOVERY_REQUIRED/);
  });
  it('rejects unexpected trailing output after stop acknowledgement', async () => {
    await assert.rejects(run(script(owned, stopped + ';console.log("extra")')), /PROTOCOL_INVALID/);
  });
});

describe('Attempt-bound private control (synthetic subprocess)', () => {
  const binding = 'a'.repeat(64);
  const bound = (event: string, digest = binding) =>
    `console.log(JSON.stringify({...${event},bindingSha256:${JSON.stringify(digest)}}))`;
  async function exercise(source: string, action: (control: NativeSupervisorControl) => Promise<void>) {
    const child = spawn(process.execPath, ['-e', source], { stdio: ['pipe','pipe','pipe'] });
    try { await action(new NativeSupervisorControl(child, 3000, binding)); }
    finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
  }
  const source = (start: string, status: string, stop: string) => `${start};
    const rl=require('node:readline').createInterface({input:process.stdin});
    rl.on('line',line=>{if(line==='status'){${status}}if(line==='stop'){${stop};rl.close();}});`;
  const start = bound("{state:'started',pid:123}");
  const status = bound("{state:'owned',pid:123}");
  const stop = bound("{state:'stopped'}");
  it('requires the same digest on startup, status and clean stop', () => exercise(source(start,status,stop), async control => {
    await control.ready(); await control.status(); await control.stopAndVerify();
  }));
  it('rejects an unbound helper', () => exercise(source(`console.log('{"state":"started","pid":123}')`,status,stop), async control => {
    await assert.rejects(control.ready(), /BINDING_MISMATCH/);
  }));
  it('rejects a different attempt on the stop response', () => exercise(source(start,status,bound("{state:'stopped'}",'b'.repeat(64))), async control => {
    await control.ready(); await assert.rejects(control.stopAndVerify(), /BINDING_MISMATCH/);
  }));
  it('rejects a different attempt on the status response', () => exercise(source(start,bound("{state:'owned',pid:123}",'b'.repeat(64)),stop), async control => {
    await control.ready(); await assert.rejects(control.status(), /BINDING_MISMATCH/);
  }));
});
