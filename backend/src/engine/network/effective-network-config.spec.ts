import { resolveEngineNetwork, normalizeLegacyNetwork, proxyAgentUrl, proxyServer, assertChromiumNetwork, assertDirectOnlyNetwork } from './effective-network-config';
import { verifiedNetworkSupport, type BrowserVerifiedNetworkCapability } from '../browser/contracts/browser-network-capability';

describe('browser consolidation phase 2 network domain', () => {
  it('represents an absent legacy URL as explicit direct intent', () => {
    expect(normalizeLegacyNetwork({})).toEqual({ mode: 'direct' });
  });
  it('uses the URL scheme rather than the legacy default type and preserves escaped credentials', () => {
    const network = normalizeLegacyNetwork({ proxyUrl: 'socks5://us%40er:p%25ss@[::1]:1080', proxyType: 'http' });
    if (network.mode !== 'proxy') throw new Error('Expected proxy');
    expect(network.protocol).toBe('socks5');
    expect(network.authentication).toEqual({ username: 'us@er', password: 'p%ss' });
    expect(proxyServer(network)).toBe('socks5://[::1]:1080');
    expect(proxyAgentUrl(network)).toBe('socks5://us%40er:p%25ss@[::1]:1080');
    expect(JSON.stringify(network)).not.toContain('p%ss');
    expect(JSON.stringify(network)).not.toContain('[::1]');
    expect(() => assertChromiumNetwork(network)).toThrow('PROXY_AUTHENTICATION_UNSUPPORTED');
    expect(() => assertDirectOnlyNetwork(network)).toThrow('PROXY_ROUTING_UNSUPPORTED');
  });
  it.each(['', 'ftp://user:secret@host', 'http://u:%zz@host', 'http://host:0', 'http:host', 'http://host/path'])(
    'fails closed for malformed or unsupported routes (%s)', proxyUrl => {
      expect(() => normalizeLegacyNetwork({ proxyUrl })).toThrow();
    });
  it('allows HTTP authentication without putting credentials in Chromium arguments', () => {
    const network = normalizeLegacyNetwork({ proxyUrl: 'https://user:secret@host' });
    if (network.mode !== 'proxy') throw new Error('Expected proxy');
    expect(network.port).toBe(443);
    expect(proxyServer(network)).toBe('https://host');
    expect(() => assertChromiumNetwork(network)).not.toThrow();
  });
  it('requires exact, current independent evidence for network capability', () => {
    const evidence: BrowserVerifiedNetworkCapability = {
      reference: { providerId: 'installed', origin: 'installed-package', version: '1.0.0', artifactSha256: 'a'.repeat(64) },
      protocol: 'http', authentication: 'none', platform: { os: 'linux', arch: 'x64' },
      executableSha256: 'b'.repeat(64), verifierVersion: '1', status: 'verified',
      checkedAt: '2026-11-25T00:00:00Z', expiresAt: '2026-11-26T00:00:00Z',
    };
    const now = Date.parse('2026-11-25T12:00:00Z');
    expect(verifiedNetworkSupport(evidence, evidence, now)).toBe('verified');
    expect(verifiedNetworkSupport(undefined, evidence, now)).toBe('unknown');
    expect(verifiedNetworkSupport(evidence, { ...evidence, authentication: 'username-password' }, now)).toBe('unknown');
    expect(verifiedNetworkSupport(evidence, { ...evidence, reference: { ...evidence.reference, artifactSha256: 'c'.repeat(64) } }, now)).toBe('unknown');
    expect(verifiedNetworkSupport(evidence, evidence, Date.parse(evidence.expiresAt))).toBe('unknown');
    expect(verifiedNetworkSupport(evidence, { ...evidence, executableSha256: 'd'.repeat(64) }, now)).toBe('unknown');
    expect(verifiedNetworkSupport(evidence, { ...evidence, verifierVersion: '2' }, now)).toBe('unknown');
    expect(verifiedNetworkSupport(evidence, { ...evidence, platform: { os: 'linux', arch: 'arm64' } }, now)).toBe('unknown');
    expect(verifiedNetworkSupport(evidence, evidence, Date.parse(evidence.checkedAt) - 1)).toBe('unknown');
    expect(verifiedNetworkSupport({ ...evidence, status: 'unsupported' }, evidence, now)).toBe('unsupported');
  });
});

// Phase 7: normalized configuration must not be overwritten by legacy input.
describe('normalized engine input', () => {
  it('preserves the same immutable network and rejects dual inputs', () => {
    const network = resolveEngineNetwork({ proxyUrl: 'socks5://fixture:1080' });
    expect(resolveEngineNetwork({ network })).toBe(network);
    expect(() => resolveEngineNetwork({ network, proxyUrl: 'http://other:8080' })).toThrow('PROXY_CONFIGURATION_INVALID');
  });
});
