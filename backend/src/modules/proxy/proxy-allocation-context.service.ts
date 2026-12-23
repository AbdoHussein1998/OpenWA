import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EngineFactory } from '../../engine/engine.factory';
import { BrowserSwitchGate } from '../../engine/browser/browser-switch-gate';
import type { ProxyNetworkConfig } from '../../engine/network/effective-network-config';
import type { ProxyAllocationCandidate } from './domain/proxy-policy';
import { currentEvidence, evidenceRouteIdentity, evidenceRuntimeIdentity, parseNetworkEvidenceSettings, readNetworkEvidence } from './proxy-network-evidence';

export type AllocationRuntimeSnapshot = ReturnType<EngineFactory['readProxyAllocationRuntime']>;
export interface ProxyAllocationContext {
  readonly runtime: AllocationRuntimeSnapshot;
  support(network: ProxyNetworkConfig): ProxyAllocationCandidate['eligibility'];
  /** Revalidate any evidence relied upon before committing desired state or opening I/O. */
  assertEvidenceCurrent?(): void;
}

/** Read-only bridge to actual engine selection. No declaration or generic probe is proof.
 * The signed reader is restricted to isolated Linux staging. Boot validation
 * still prohibits its enablement until live canaries pass.
 */
@Injectable()
export class ProxyAllocationContextService {
  constructor(private readonly factory: EngineFactory, private readonly gate: BrowserSwitchGate,
    private readonly config: ConfigService) {}

  reserve(): () => void {
    // Local gate is not a cross-node maintenance fence. Reject known cluster setups.
    // Absence of these settings is NOT proof of single-node operation (release gate remains off).
    if (this.config.get<string>('session.nodeUrl') || process.env.NODE_URL ||
        process.env.BROWSER_PACKAGE_CLUSTER_MODE === 'true') {
      throw new ServiceUnavailableException({ code: 'PROXY_SHARED_MAINTENANCE_REQUIRED' });
    }
    return this.gate.reserveProxyAllocation();
  }

  capture(): ProxyAllocationContext {
    try {
      const runtime = this.factory.readProxyAllocationRuntime();
      const evidence = this.captureEvidence(runtime);
      const reliedOn = new Set<string>();
      return { runtime, support: network => {
        // Current managed CDP handoff explicitly enforces direct-only (including V3).
        if (runtime.runtimeKind === 'managed-cdp') return 'unsupported';
        if (runtime.runtimeKind === 'chromium-direct' && network.authentication &&
            (network.protocol === 'socks4' || network.protocol === 'socks5')) return 'unsupported';
        if (runtime.retirementKind === 'baileys' && network.protocol === 'socks4') return 'unsupported';
        if (!evidence) return 'unknown';
        const route = evidenceRouteIdentity(network);
        if (!route || !currentEvidence(evidence, route, Date.now())) return 'unknown';
        reliedOn.add(route);
        return 'verified';
      }, assertEvidenceCurrent: () => {
        if (!reliedOn.size) return;
        const fresh = this.captureEvidence(runtime);
        if (!fresh || !evidence || fresh.fileSha256 !== evidence.fileSha256 || fresh.runtimeSha256 !== evidence.runtimeSha256 ||
            [...reliedOn].some(route => !currentEvidence(fresh, route, Date.now()))) {
          throw new ServiceUnavailableException({ code: 'PROXY_RUNTIME_EVIDENCE_REQUIRED' });
        }
      } };
    } catch {
      throw new ServiceUnavailableException({ code: 'PROXY_ROUTE_CONTEXT_UNAVAILABLE' });
    }
  }

  private captureEvidence(runtime: AllocationRuntimeSnapshot) {
    // This is not an independent host attestor. Only accept operator-pinned, externally
    // verified evidence in explicit single-node staging with pinned runtimes.
    if (process.env.PROXY_NETWORK_EVIDENCE_ENABLED !== 'true' ||
        process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED !== 'true' || process.env.PROXY_REGISTRY_ENABLED !== 'true' ||
        this.config.get<string>('session.nodeUrl') || process.env.NODE_URL ||
        process.env.BROWSER_PACKAGE_CLUSTER_MODE === 'true' || process.env.DATABASE_LOGGING === 'true') return;
    try {
      const settings = parseNetworkEvidenceSettings(process.env);
      const identity = evidenceRuntimeIdentity(runtime, settings.deploymentSha256);
      if (identity) return readNetworkEvidence(settings, identity);
    } catch { /* Missing, malformed, revoked or unreadable evidence is unknown. */ }
  }

  assertCurrent(context: ProxyAllocationContext): void {
    const current = this.capture().runtime;
    const previous = context.runtime;
    if (current.engine !== previous.engine || current.instance !== previous.instance ||
        current.runtimeKind !== previous.runtimeKind || current.retirementKind !== previous.retirementKind ||
        current.key !== previous.key) {
      throw new ServiceUnavailableException({ code: 'PROXY_ROUTE_CONTEXT_CHANGED' });
    }
    context.assertEvidenceCurrent?.();
  }
}
