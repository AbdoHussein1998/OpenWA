import type { NetworkAuthenticationKind, NetworkProxyProtocol } from '../../network/effective-network-config';
import { sameBrowserReference, type BrowserPackageReference } from './browser-package-reference';
import type { BrowserSupportedPlatform } from './browser-provider-descriptor';

/** A provider declaration cannot authorize proxy use. */
export interface BrowserDeclaredNetworkCapability {
  readonly protocol: NetworkProxyProtocol;
  readonly authentication: NetworkAuthenticationKind;
  readonly support: 'declared-supported' | 'unsupported' | 'unknown';
}

/** Secret-free trusted probe evidence. No endpoint, credentials or raw diagnostics. */
export interface BrowserVerifiedNetworkCapability {
  readonly reference: BrowserPackageReference;
  readonly protocol: NetworkProxyProtocol;
  readonly authentication: NetworkAuthenticationKind;
  readonly status: 'verified' | 'unsupported' | 'unknown';
  readonly platform: BrowserSupportedPlatform;
  readonly executableSha256: string;
  readonly verifierVersion: string;
  readonly checkedAt: string;
  readonly expiresAt: string;
}

/** Evidence must match the exact reference, host executable, verifier, and platform. */
export function verifiedNetworkSupport(
  evidence: BrowserVerifiedNetworkCapability | undefined,
  request: Pick<BrowserVerifiedNetworkCapability, 'reference' | 'protocol' | 'authentication' |
    'platform' | 'executableSha256' | 'verifierVersion'>,
  nowMs: number,
): 'verified' | 'unsupported' | 'unknown' {
  if (!evidence || !sameBrowserReference(evidence.reference, request.reference) ||
      evidence.protocol !== request.protocol || evidence.authentication !== request.authentication ||
      evidence.platform.os !== request.platform.os || evidence.platform.arch !== request.platform.arch ||
      evidence.executableSha256 !== request.executableSha256 || !/^[a-f0-9]{64}$/.test(request.executableSha256) ||
      evidence.verifierVersion !== request.verifierVersion || !request.verifierVersion || !Number.isFinite(nowMs)) return 'unknown';
  if (request.reference.origin === 'installed-package' && !/^[a-f0-9]{64}$/.test(request.reference.artifactSha256 ?? '')) return 'unknown';
  if (request.reference.origin !== 'installed-package' && request.reference.artifactSha256 !== undefined) return 'unknown';
  const checked = Date.parse(evidence.checkedAt);
  const expires = Date.parse(evidence.expiresAt);
  if (!Number.isFinite(checked) || !Number.isFinite(expires) || checked > nowMs || nowMs >= expires) return 'unknown';
  return evidence.status === 'verified' || evidence.status === 'unsupported' ? evidence.status : 'unknown';
}
