import { DataSource } from 'typeorm';
import { normalizeLegacyNetwork } from '../../engine/network/effective-network-config';
import { Session } from '../session/entities/session.entity';
import { ProxyResolverService } from './proxy-resolver.service';
import { ProxyRegistryService } from './proxy-registry.service';
import { ProxyAllocationContextService } from './proxy-allocation-context.service';

// Fixture support is not evidence of real browser/engine compatibility.
describe('ProxyResolverService', () => {
  let row: Partial<Session>;
  let jobs: number;
  let status: string;
  let support: 'verified' | 'unsupported' | 'unknown';
  let resolver: ProxyResolverService;
  let assertContext: jest.Mock;
  beforeEach(() => {
    row = { id: 's', name: 'session', assignedProxyId: null, proxyUrl: null, proxyType: null,
      lifecycleIntent: 'UNSPECIFIED', lifecycleGeneration: 0, proxyConfigVersion: 0, legacyProxySecretRequired: false };
    jobs = 0; status = 'DEPLOYED'; support = 'verified';
    const source = { manager: {}, getRepository: (entity: unknown) => entity === Session ?
      { findOneBy: async () => ({ ...row }) } : { countBy: async () => jobs } } as unknown as DataSource;
    const registry = { load: async () => ({ id: 'p', status, configRevision: 1 }),
      network: () => normalizeLegacyNetwork({ proxyUrl: 'http://fixture:8080' }) } as unknown as ProxyRegistryService;
    assertContext = jest.fn();
    const contexts = { capture: () => ({ support: () => support }), assertCurrent: assertContext } as unknown as ProxyAllocationContextService;
    resolver = new ProxyResolverService(source, registry, contexts);
  });
  it('resolves direct, legacy and managed from fresh rows without allocation', async () => {
    expect(await resolver.resolve('s')).toMatchObject({ source: 'direct', network: { mode: 'direct' } });
    row.proxyUrl = 'socks5://fixture:1080';
    expect(await resolver.resolve('s')).toMatchObject({ source: 'legacy', network: { protocol: 'socks5' } });
    row.proxyUrl = null; row.assignedProxyId = 'p'; row.proxyConfigVersion = 1;
    const route = await resolver.resolve('s');
    expect(route).toMatchObject({ source: 'managed', proxyId: 'p', network: { protocol: 'http' } });
    await resolver.assertCurrent(route);
    expect(assertContext).toHaveBeenCalledTimes(1);
  });
  it.each(['unknown', 'unsupported'] as const)('rejects %s managed support, never substitutes direct', async value => {
    row.assignedProxyId = 'p'; row.proxyConfigVersion = 1; support = value;
    await expect(resolver.resolve('s')).rejects.toMatchObject({ response: { code: value === 'unknown' ? 'PROXY_RUNTIME_EVIDENCE_REQUIRED' : 'PROXY_RUNTIME_UNSUPPORTED' } });
  });
  it('admits only the opted-in tracked Chromium session with recent TCP reachability', async () => {
    const env = jest.replaceProperty(process, 'env', { ...process.env, PROXY_TRIAL_SESSION_ID: 's',
      NODE_URL: '', BROWSER_PACKAGE_CLUSTER_MODE: 'false' });
    try {
      row.assignedProxyId = 'p'; row.proxyConfigVersion = 1; support = 'unknown';
      const proxy = { id: 'p', status, configRevision: 1, lastTestAt: new Date(), lastTestStatus: 'TUNNEL_REFUSED' };
      const runtime = { runtimeKind: 'chromium-direct' };
      const attempts = { enabled: true };
      Object.assign(resolver, {
        attempts,
        contexts: { capture: () => ({ runtime, support: () => support }) },
        registry: { load: async () => proxy, network: () => normalizeLegacyNetwork({ proxyUrl: 'http://fixture:8080' }) },
      });
      await expect(resolver.resolve('s')).resolves.toMatchObject({ source: 'managed', network: { mode: 'proxy' } });
      const rejected = (code: string) => expect(resolver.resolve('s')).rejects.toMatchObject({ response: { code } });
      support = 'unsupported';
      await rejected('PROXY_RUNTIME_UNSUPPORTED');
      support = 'unknown';
      proxy.lastTestAt = new Date(0);
      await rejected('PROXY_TEST_REQUIRED');
      proxy.lastTestAt = new Date();
      attempts.enabled = false;
      await rejected('PROXY_RUNTIME_EVIDENCE_REQUIRED');
      attempts.enabled = true;
      runtime.runtimeKind = 'managed-cdp';
      await rejected('PROXY_RUNTIME_EVIDENCE_REQUIRED');
      runtime.runtimeKind = 'chromium-direct';
      process.env.PROXY_TRIAL_SESSION_ID = 'other';
      await rejected('PROXY_RUNTIME_EVIDENCE_REQUIRED');
    } finally {
      env.restore();
    }
  });
  it('admits any assigned chromium-direct or baileys session under PROXY_ALLOW_UNVERIFIED_LOCAL', async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      PROXY_REGISTRY_ENABLED: 'true',
      PROXY_OFFLINE_ASSIGNMENT_ENABLED: 'true',
      PROXY_RUNTIME_ATTEMPTS_ENABLED: 'true',
      PROXY_ALLOW_UNVERIFIED_LOCAL: 'true',
      PROXY_TRIAL_SESSION_ID: 'someone-else',
      NODE_URL: '',
      BROWSER_PACKAGE_CLUSTER_MODE: 'false',
    });
    try {
      row.assignedProxyId = 'p'; row.proxyConfigVersion = 1; support = 'unknown';
      const proxy = { id: 'p', status, configRevision: 1, lastTestAt: null, lastTestStatus: null };
      const runtime: { runtimeKind: string | null; retirementKind: string | null } = { runtimeKind: 'chromium-direct', retirementKind: 'chromium-direct' };
      const attempts = { enabled: true };
      Object.assign(resolver, {
        attempts,
        contexts: { capture: () => ({ runtime, support: () => support }) },
        registry: { load: async () => proxy, network: () => normalizeLegacyNetwork({ proxyUrl: 'http://fixture:8080' }) },
      });
      await expect(resolver.resolve('s')).resolves.toMatchObject({ source: 'managed', network: { mode: 'proxy' } });
      runtime.runtimeKind = null;
      runtime.retirementKind = 'baileys';
      await expect(resolver.resolve('s')).resolves.toMatchObject({ source: 'managed', network: { mode: 'proxy' } });
      support = 'unsupported';
      await expect(resolver.resolve('s')).rejects.toMatchObject({ response: { code: 'PROXY_RUNTIME_UNSUPPORTED' } });
      support = 'unknown';
      runtime.runtimeKind = 'managed-cdp';
      runtime.retirementKind = 'managed-cdp';
      await expect(resolver.resolve('s')).rejects.toMatchObject({ response: { code: 'PROXY_RUNTIME_EVIDENCE_REQUIRED' } });
      process.env.NODE_URL = 'http://10.0.0.2:2785';
      runtime.runtimeKind = 'chromium-direct';
      runtime.retirementKind = 'chromium-direct';
      await expect(resolver.resolve('s')).rejects.toMatchObject({ response: { code: 'PROXY_RUNTIME_EVIDENCE_REQUIRED' } });
    } finally {
      env.restore();
    }
  });
  it('rejects contradictory route or redacted legacy secret', async () => {
    row.assignedProxyId = 'p'; row.proxyConfigVersion = 1; row.proxyUrl = 'http://fixture:8080';
    await expect(resolver.resolve('s')).rejects.toMatchObject({ response: { code: 'PROXY_ROUTE_STATE_INVALID' } });
    row.assignedProxyId = null; row.legacyProxySecretRequired = true;
    await expect(resolver.resolve('s')).rejects.toMatchObject({ response: { code: 'PROXY_LEGACY_SECRET_REQUIRED' } });
  });
  it('rejects deletion, STOP and outstanding retirement', async () => {
    row.assignedProxyId = 'p'; row.proxyConfigVersion = 1; status = 'DELETING';
    await expect(resolver.resolve('s')).rejects.toMatchObject({ response: { code: 'PROXY_REFERENCE_UNAVAILABLE' } });
    row.lifecycleIntent = 'STOP';
    await expect(resolver.resolve('s')).rejects.toMatchObject({ response: { code: 'PROXY_STOP_INTENT' } });
    row.lifecycleIntent = 'RUN'; jobs = 1;
    await expect(resolver.resolve('s')).rejects.toMatchObject({ response: { code: 'PROXY_RETIREMENT_PENDING' } });
  });
  it('rejects stale route generations', async () => {
    const route = await resolver.resolve('s');
    row.lifecycleGeneration = 1;
    await expect(resolver.assertCurrent(route)).rejects.toThrow('PROXY_ROUTE_ATTEMPT_RETIRED');
  });
});
