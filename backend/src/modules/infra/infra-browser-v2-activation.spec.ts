import { InfraBrowserV2ActivationService } from './infra-browser-v2-activation.service';

const SESSION = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const HASH = 'a'.repeat(64);
const REPORT_HASH = 'b'.repeat(64);
const TARGET = { origin: 'installed-package', providerId: 'obscura', version: '1.2.3', artifactSha256: HASH } as const;
const LEGACY = { reference: { origin: 'built-in', providerId: 'brave', version: 'built-in' },
  runtimeKind: 'chromium-direct', profileKind: 'chromium-user-data-dir' } as const;
const PIN = { reference: TARGET, runtimeKind: 'managed-cdp', profileKind: 'isolated-volume',
  compatibilityReportSha256: REPORT_HASH } as const;
const RECORD = { reference: TARGET, revision: 4, state: 'compatible', runtimeKind: 'managed-cdp',
  profileKind: 'isolated-volume', compatibility: { reportSha256: REPORT_HASH } } as const;

/** Tests the I5f transaction orchestration without launching external browsers. */
function harness(options: { proxy?: boolean; ready?: boolean; selector?: 'target' | 'legacy' } = {}) {
  let activeIds = [SESSION];
  let activePointer: typeof TARGET | null = null;
  let journal: Record<string, unknown> | null = null;
  const calls = { stopped: 0, restarted: 0, committed: 0, deactivated: 0 };
  const packages = {
    get: jest.fn(async () => RECORD),
    getActiveReference: jest.fn(async () => activePointer),
    recordActivation: jest.fn(async (ref: typeof TARGET) => { activePointer = ref; calls.committed++; }),
    recordDeactivation: jest.fn(async () => { activePointer = null; calls.deactivated++; }),
  };
  const sessions = {
    getActiveSessionIds: jest.fn(() => activeIds.slice()),
    isActive: jest.fn((id: string) => activeIds.includes(id)),
    stop: jest.fn(async (id: string) => { activeIds = activeIds.filter(value => value !== id); calls.stopped++; }),
    start: jest.fn(async (id: string) => { activeIds.push(id); }),
  };
  const selector = { getStatus: () => ({ initialized: true, ready: true,
    reference: options.selector === 'legacy' ? null : TARGET }) };
  const repo = { find: jest.fn(async () => [{ id: SESSION,
    status: options.ready === false ? 'disconnected' : 'ready',
    proxyUrl: options.proxy ? 'http://proxy.local:8080' : null,
    nodeId: null, leaseExpiresAt: null }]) };
  const service = new InfraBrowserV2ActivationService(
    { get: () => 'whatsapp-web.js' } as never,
    { getSelection: () => ({ running: { type: 'brave' }, pendingRestart: false, blockedByPluginOverride: false }) } as never,
    { getStatus: () => ({ phase: 'idle' }) } as never,
    { snapshot: () => ({ resolveProvider: () => ({ descriptor: LEGACY }),
      resolveReference: () => ({ revision: RECORD.revision, packageState: RECORD.state }) }) } as never,
    sessions as never,
    { nodeId: 'host-1' } as never,
    { begin: jest.fn(), end: jest.fn(), reserveMaintenance: () => () => {} } as never,
    { shutdown: jest.fn(() => { calls.restarted++; }) } as never,
    repo as never,
    packages as never,
    { getLaunchContract: jest.fn(async () => ({ kind: 'legacy-chromium-v2' })), inspect: jest.fn(async () => ({ runnableOnHost: true, entrypointPath: '/verified/binary' })) } as never,
    selector as never,
    { view: jest.fn(async () => ({ status: 'ready-with-warnings', securityReadiness: true,
      trustedReportAvailable: true, warnings: [{ code: 'INDEXEDDB_NOT_PERSISTENT' }] })) } as never,
  );
  // The production journal constructor is deliberately not used by this unit test.
  const fakeJournal = {
    read: () => journal,
    prepare: async (input: Record<string, unknown>, check: () => Promise<void>) => {
      await check(); journal = { ...input, operationId: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
        revision: 0, phase: 'prepared' }; return journal;
    },
    transition: async (id: string, revision: number, phase: string, check: () => Promise<void>, restore?: readonly string[]) => {
      expect(journal?.operationId).toBe(id);
      expect(journal?.revision).toBe(revision);
      await check(); journal = { ...journal, phase, revision: revision + 1, ...(restore !== undefined ? { previouslyActive: [...restore] } : {}) }; return journal;
    },
    clearTerminal: async (_id: string, check: () => Promise<void>) => { await check(); journal = null; },
  };
  Object.defineProperty(service, 'journal', { value: fakeJournal });
  return {
    service, calls, packages, sessions,
    setJournal: (phase: string, revision = 1, previousProvider: object = LEGACY) => {
      journal = { operationId: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa', phase, revision,
        previouslyReady: [SESSION], previousProvider, targetProvider: PIN, featureWarningCodes: [] };
    },
    getJournal: () => journal,
    setActive: (ref: typeof TARGET) => { activePointer = ref; },
  };
}

describe('I5f exact-version WhatsApp activation transaction', () => {
  const previous = process.env.BROWSER_V2_ACTIVATION_ENABLED;
  afterAll(() => {
    if (previous === undefined) delete process.env.BROWSER_V2_ACTIVATION_ENABLED;
    else process.env.BROWSER_V2_ACTIVATION_ENABLED = previous;
  });

  it('is disabled by default and never drains sessions', async () => {
    delete process.env.BROWSER_V2_ACTIVATION_ENABLED;
    const f = harness();
    await expect(f.service.activate('obscura', '1.2.3', HASH, true, true))
      .rejects.toThrow();
    expect(f.calls.stopped).toBe(0);
  });

  it('refuses proxy bypass before draining sessions', async () => {
    process.env.BROWSER_V2_ACTIVATION_ENABLED = 'true';
    const f = harness({ proxy: true });
    await expect(f.service.activate('obscura', '1.2.3', HASH, true, true))
      .rejects.toThrow();
    expect(f.calls.stopped).toBe(0);
  });

  it('pins exact hash and keeps active pointer uncommitted during restart', async () => {
    process.env.BROWSER_V2_ACTIVATION_ENABLED = 'true';
    const f = harness();
    // Isolate the transaction from OS-specific preflight in this synthetic unit test.
    jest.spyOn(f.service as any, 'assertEnabled').mockImplementation(() => undefined);
    const result = await f.service.activate('obscura', '1.2.3', HASH, true, true);
    expect(result.accepted).toBe(true);
    expect(result.featureWarningCodes).toContain('INDEXEDDB_NOT_PERSISTENT');
    expect(f.calls.stopped).toBe(1);
    expect(f.calls.restarted).toBe(1);
    expect(f.calls.committed).toBe(0);
    expect(f.getJournal()?.phase).toBe('restarting');
  });

  it('requires actual READY session recovery before committing package activation', async () => {
    process.env.BROWSER_V2_ACTIVATION_ENABLED = 'true';
    const f = harness({ ready: false });
    jest.spyOn(f.service as any, 'assertEnabled').mockImplementation(() => undefined);
    f.setJournal('restarting');
    await expect(f.service.verify()).rejects.toThrow();
    expect(f.calls.committed).toBe(0);
    expect(f.getJournal()?.phase).toBe('restarting');
  });

  it('commits only after READY proof with a matching selected runtime', async () => {
    process.env.BROWSER_V2_ACTIVATION_ENABLED = 'true';
    const f = harness();
    jest.spyOn(f.service as any, 'assertEnabled').mockImplementation(() => undefined);
    f.setJournal('restarting');
    const result = await f.service.verify();
    expect(result.verified).toBe(true);
    expect(f.calls.committed).toBe(1);
    expect(f.getJournal()?.phase).toBe('verified');
  });

  it('allows rollback with activation disabled and deactivates pointer only after restored READY', async () => {
    delete process.env.BROWSER_V2_ACTIVATION_ENABLED;
    const f = harness({ selector: 'legacy' });
    f.setJournal('verified', 3);
    f.setActive(TARGET);
    const pending = await f.service.rollback(true);
    expect(pending.restarting).toBe(true);
    expect(f.calls.deactivated).toBe(0);
    expect(f.getJournal()?.phase).toBe('rollback-restarting');
    const done = await f.service.verifyRollback();
    expect(done.rolledBack).toBe(true);
    expect(f.calls.deactivated).toBe(1);
    expect(f.getJournal()?.phase).toBe('rolled-back');
  });
});
