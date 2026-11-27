import * as assert from 'node:assert/strict';
import { BrowserManagedCdpClientLeaseGuard } from './browser-managed-cdp-client-lease-guard';
import type { ManagedCdpWhatsAppHandoff } from './browser-managed-cdp-whatsapp-handoff';

function guarded(options?: { initError?: boolean; destroyError?: boolean; stopError?: boolean; releaseError?: boolean; hangDestroy?: boolean }) {
  const order: string[] = [];
  let stopError = Boolean(options?.stopError);
  let releaseError = Boolean(options?.releaseError);
  const client = { initialize: async () => {
    order.push('initialize'); if (options?.initError) throw new Error('INIT_FAILED');
  }, destroy: async () => {
    order.push('destroy');
    if (options?.destroyError) throw new Error('CDP_CLOSED_UNCLEANLY');
    if (options?.hangDestroy) await new Promise<never>(() => undefined);
  } };
  const handoff = { stopAndVerify: async () => {
    order.push('verified-stop'); if (stopError) throw new Error('BROWSER_STILL_ALIVE');
  } } as unknown as ManagedCdpWhatsAppHandoff;
  const guard = new BrowserManagedCdpClientLeaseGuard(client, handoff, async () => {
    order.push('release'); if (releaseError) throw new Error('LEASE_IO_FAILURE');
  }, 15);
  return { guard, order, setStopError: (value: boolean) => { stopError = value; },
    setReleaseError: (value: boolean) => { releaseError = value; } };
}

describe('I5c managed-CDP Client / profile-lease cleanup', () => {
  it('initializes then destroys CDP, verifies owned process stop and finally releases profile lease', async () => {
    const f = guarded(); await f.guard.initialize();
    assert.deepEqual(await f.guard.close(), { verifiedStopped: true, leaseReleased: true });
    assert.deepEqual(f.order, ['initialize', 'destroy', 'verified-stop', 'release']);
    await f.guard.close(); assert.equal(f.order.filter(x => x === 'release').length, 1);
  });
  it('retains the profile lease on an unverified native process and retries safely', async () => {
    const f = guarded({ stopError: true }); await f.guard.initialize();
    await assert.rejects(f.guard.close(), /BROWSER_STILL_ALIVE/);
    assert.deepEqual(f.order, ['initialize', 'destroy', 'verified-stop']);
    f.setStopError(false);
    assert.deepEqual(await f.guard.close(), { verifiedStopped: true, leaseReleased: true });
    assert.deepEqual(f.order, ['initialize', 'destroy', 'verified-stop', 'verified-stop', 'release']);
  });
  it('a failing Puppeteer destroy never bypasses native verified stop', async () => {
    const f = guarded({ destroyError: true }); await f.guard.initialize();
    const outcome = await f.guard.close();
    assert.match(outcome.clientDestroyWarning || '', /CDP_CLOSED_UNCLEANLY/);
    assert.deepEqual(f.order, ['initialize', 'destroy', 'verified-stop', 'release']);
  });
  it('a hung Puppeteer destroy has a bounded grace window and still verifies native stop', async () => {
    const f = guarded({ hangDestroy: true }); await f.guard.initialize();
    const outcome = await f.guard.close();
    assert.match(outcome.clientDestroyWarning || '', /CLIENT_CDP_DESTROY_TIMEOUT/);
    assert.deepEqual(f.order, ['initialize', 'destroy', 'verified-stop', 'release']);
  });
  it('a failed initialization cleans the managed browser before releasing its lease', async () => {
    const f = guarded({ initError: true });
    await assert.rejects(f.guard.initialize(), /INIT_FAILED/);
    assert.deepEqual(f.order, ['initialize', 'destroy', 'verified-stop', 'release']);
    await assert.rejects(f.guard.initialize(), /MANAGED_CDP_CLIENT_GENERATION_ALREADY_USED/);
  });
  it('a failed init and failed native shutdown propagates both errors without releasing lease', async () => {
    const f = guarded({ initError: true, stopError: true });
    await assert.rejects(f.guard.initialize(), (e: any) => e.message === 'MANAGED_CDP_INIT_AND_STOP_FAILED');
    assert.deepEqual(f.order, ['initialize', 'destroy', 'verified-stop']);
    f.setStopError(false); await f.guard.close();
    assert.equal(f.order.at(-1), 'release');
  });
  it('a failed filesystem lease release is retriable without repeated native process operations', async () => {
    const f = guarded({ releaseError: true }); await f.guard.initialize();
    await assert.rejects(f.guard.close(), /LEASE_IO_FAILURE/);
    f.setReleaseError(false); await f.guard.close();
    assert.equal(f.order.filter(x => x === 'verified-stop').length, 1);
    assert.equal(f.order.filter(x => x === 'release').length, 2);
  });
  it('fences a late init result after teardown and does not revive a retired generation', async () => {
    const order: string[] = [];
    let fulfill!: () => void;
    const block = new Promise<void>(resolve => { fulfill = resolve; });
    const client = { initialize: async () => { await block; }, destroy: async () => { order.push('destroy'); } };
    const handoff = { stopAndVerify: async () => { order.push('stop'); } } as unknown as ManagedCdpWhatsAppHandoff;
    const guard = new BrowserManagedCdpClientLeaseGuard(client, handoff, async () => { order.push('release'); });
    const initializing = guard.initialize();
    await guard.close();
    fulfill();
    await assert.rejects(initializing, /MANAGED_CDP_CLIENT_CLOSED_DURING_INIT/);
    assert.deepEqual(order, ['destroy', 'stop', 'release']);
  });
  it('concurrent close calls do not double-destroy or double-release', async () => {
    const f = guarded(); await f.guard.initialize();
    const [one, two] = await Promise.all([f.guard.close(), f.guard.close()]);
    assert.equal(one.leaseReleased, true); assert.equal(two.leaseReleased, true);
    assert.deepEqual(f.order, ['initialize', 'destroy', 'verified-stop', 'release']);
  });
});
