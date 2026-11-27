import type {
  BrowserCompatibilityResult, BrowserProfileStrategy,
  BrowserRuntimeProvider, BrowserRuntimePreparation,
} from './index';
import { BrowserPlatformError } from './browser-runtime-error';

/** Compile-time contract for a future independent CDP browser. Never launched. */
describe('P1 browser domain contracts', () => {
  it('can describe a hypothetical managed CDP browser without Chromium flags or vendor fields', async () => {
    let prepared = false;
    const provider: BrowserRuntimeProvider = {
      descriptor: {
        reference: { providerId: 'example-independent-engine', version: '2.0.0', origin: 'installed-package' },
        displayName: 'Example Independent Engine',
        runtimeKind: 'managed-cdp', profileKind: 'isolated-volume',
        supportedPlatforms: [{ os: 'linux', arch: 'x64' }],
        declaredCapabilities: ['indexeddb'],
      },
      async prepare(request): Promise<BrowserRuntimePreparation> {
        prepared = true;
        const handle = {
          reference: request.reference,
          runtimeKind: 'managed-cdp' as const,
          connection: { mode: 'cdp' as const, browserWSEndpoint: 'ws://127.0.0.1:9222/devtools/browser/test' },
          ownership: { sessionId: request.sessionId, ownerToken: request.ownerToken },
          isAlive: async () => true,
          stop: async () => undefined,
          dispose: async () => undefined,
        };
        return { kind: 'managed-cdp', handle };
      },
    };
    const result = await provider.prepare({
      sessionId: 's1', reference: provider.descriptor.reference, ownerToken: 'secret',
      profile: { sessionId: 's1', reference: provider.descriptor.reference,
        strategyKind: 'isolated-volume', persistent: true }, headless: true,
    });
    expect(prepared).toBe(true);
    expect(result.kind).toBe('managed-cdp');
    if (result.kind === 'chromium-direct') throw new Error('Expected managed-cdp');
    expect(result.handle.ownership.sessionId).toBe('s1');
  });

  it('separates vendor-declared browser features from independently verified readiness', () => {
    const report: BrowserCompatibilityResult = {
      reference: { providerId: 'example-independent-engine', version: '2.0.0', origin: 'installed-package' },
      verifierVersion: 'p1-contract-fixture', checkedAt: '2026-11-23T00:00:00.000Z',
      whatsappWebJsVersion: '1.34.8',
      readiness: 'not-tested',
      checks: [
        { id: 'indexeddb-persistence', status: 'not-tested' },
        { id: 'whatsapp-session-restoration', status: 'not-tested' },
      ],
    };
    expect(report.readiness).toBe('not-tested');
    expect(report.checks.every(c => c.status === 'not-tested')).toBe(true);
  });

  it('keeps profile checkpointing separate from process ownership', () => {
    const strategy: BrowserProfileStrategy = {
      kind: 'isolated-volume', checkpointPolicy: 'unsupported',
      allocate: async (sessionId, reference) => ({
        sessionId, reference, strategyKind: 'isolated-volume', persistent: true,
      }),
      preflight: async () => undefined,
      acquireExclusiveLease: async (profile) => ({
        sessionId: profile.sessionId, ownerToken: 'not-to-be-logged',
        releaseAfterVerifiedStop: async () => undefined,
      }),
      checkpoint: async () => { throw new BrowserPlatformError('PROFILE_STRATEGY_UNSUPPORTED'); },
      restore: async () => { throw new BrowserPlatformError('PROFILE_STRATEGY_UNSUPPORTED'); },
    };
    expect(strategy.checkpointPolicy).toBe('unsupported');
    expect(strategy.checkpoint({
      sessionId: 's1', reference: { providerId: 'example', version: '2', origin: 'installed-package' },
      strategyKind: 'isolated-volume', persistent: true,
    })).rejects.toMatchObject({ code: 'PROFILE_STRATEGY_UNSUPPORTED' });
  });
});
