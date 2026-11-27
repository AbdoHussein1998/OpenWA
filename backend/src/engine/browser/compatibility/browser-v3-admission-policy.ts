import * as path from 'node:path';
import { browserV3HostDiagnostics } from '../platform/browser-v3-host-diagnostics';

/**
 * Browser-neutral production gates for a signed V3 managed-CDP plugin.
 *
 * Every caller (preview, activation and startup) uses this policy. A signed
 * manifest, CDP handshake, optional feature-warning acknowledgement, or an
 * environment flag is NOT proof of kernel-enforced native code containment.
 * Only a trusted host-supervisor implementation can supply those attestations.
 */
export interface BrowserV3AdmissionInput {
  readonly platform: NodeJS.Platform;
  readonly nativeIsolationCertified: boolean;
  readonly windowsJobAndListenerCertified: boolean;
  readonly proxyEgressCertified: boolean;
  readonly proxyMode: 'none' | 'host-private-channel-v1';
  readonly durableProfileRoot?: string;
  /** The independently authenticated compatibility report's feature warnings. */
  readonly featureWarnings: readonly { readonly code: string }[];
}

export type BrowserV3AdmissionBlocker =
  | 'V3_WINDOWS_JOB_AND_LISTENER_NOT_CERTIFIED'
  | 'V3_RUNTIME_PLATFORM_UNSUPPORTED'
  | 'V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED'
  | 'V3_WHATSAPP_FEATURE_EVIDENCE_REQUIRED'
  | 'V3_PROXY_EGRESS_NOT_CERTIFIED'
  | 'V3_DURABLE_PROFILE_ROOT_REQUIRED';

export function v3AdmissionBlockers(input: BrowserV3AdmissionInput): readonly BrowserV3AdmissionBlocker[] {
  const blockers: BrowserV3AdmissionBlocker[] = [];
  if (input.platform === 'win32') {
    if (!input.windowsJobAndListenerCertified) blockers.push('V3_WINDOWS_JOB_AND_LISTENER_NOT_CERTIFIED');
  } else if (input.platform !== 'linux') blockers.push('V3_RUNTIME_PLATFORM_UNSUPPORTED');
  if (!input.nativeIsolationCertified) blockers.push('V3_NATIVE_OS_ISOLATION_NOT_CERTIFIED');
  if (input.featureWarnings.length) blockers.push('V3_WHATSAPP_FEATURE_EVIDENCE_REQUIRED');
  if (input.proxyMode !== 'none' && !input.proxyEgressCertified)
    blockers.push('V3_PROXY_EGRESS_NOT_CERTIFIED');
  if (!input.durableProfileRoot || !path.isAbsolute(input.durableProfileRoot))
    blockers.push('V3_DURABLE_PROFILE_ROOT_REQUIRED');
  return Object.freeze(blockers);
}

/** Current production has no audited sandbox/proxy/Windows attestor. No manifest
 * or environment variable can override these false values. This prevents
 * staging-only CDP results being accidentally promoted to production use. */
export function v3UncertifiedHostGates(input: Omit<BrowserV3AdmissionInput,
  'nativeIsolationCertified' | 'windowsJobAndListenerCertified' | 'proxyEgressCertified'>):
  readonly BrowserV3AdmissionBlocker[] {
  return v3AdmissionBlockers({ ...input, nativeIsolationCertified: false,
    windowsJobAndListenerCertified: false, proxyEgressCertified: false });
}

/** Single production gate while the native runtime is unavailable. Host
 * diagnostics are observations, not positive certification. All V3 callers
 * retain the existing policy blockers in their original order. */
export function v3CurrentProductionBlockers(input: Parameters<typeof v3UncertifiedHostGates>[0]): readonly string[] {
  return Object.freeze([...new Set([
    ...v3UncertifiedHostGates(input),
    ...browserV3HostDiagnostics().blockers,
    'V3_COMPATIBILITY_PROBE_NOT_RUN',
  ])]);
}
