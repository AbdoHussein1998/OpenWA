import { incompatibleBrowserSessions } from './browser-switch-network';

describe('managed assignment browser preflight', () => {
  it.each(['chromium-direct', 'managed-cdp'] as const)('blocks unresolved routes for %s', runtime => {
    expect(incompatibleBrowserSessions([
      { id: 'managed', assignedProxyId: 'p', proxyUrl: null },
      { id: 'redacted', legacyProxySecretRequired: true, proxyUrl: null },
      { id: 'direct', proxyUrl: null },
    ], runtime)).toEqual(['managed', 'redacted']);
  });
  it('retains historical legacy admission rules', () => {
    const rows = [{ id: 'legacy', proxyUrl: 'http://fixture:8080' }, { id: 'auth-socks', proxyUrl: 'socks5://u:p@fixture:1080' }];
    expect(incompatibleBrowserSessions(rows, 'chromium-direct')).toEqual(['auth-socks']);
    expect(incompatibleBrowserSessions(rows, 'managed-cdp')).toEqual(['legacy', 'auth-socks']);
  });
});
