import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FeatureFlags, resolveFeatureFlags } from '../../config/feature-flags';

type ProxyFlag = keyof Pick<FeatureFlags, 'proxyRegistry' | 'proxyAllocation' | 'proxyMutations'>;

@Injectable()
export class ProxyFeatureGate {
  constructor(private readonly config: ConfigService) {}

  /** Read-only UI admission information. Never authorizes a mutation. */
  capabilities(): { registryEnabled: boolean; mutationsEnabled: boolean } {
    return { registryEnabled: resolveFeatureFlags(this.config).proxyRegistry, mutationsEnabled: false };
  }

  requireRegistry(): void {
    if (!resolveFeatureFlags(this.config).proxyRegistry) this.unavailable('proxyRegistry');
  }

  /** Keep public mutations closed until runtime acceptance is complete. */
  requireMutations(): void { this.requireRegistry(); this.unavailable('proxyMutations'); }

  /** Unfinished routes stay inert, even if a caller bypasses env validation. */
  unavailable(flag: ProxyFlag): never {
    const enabled = resolveFeatureFlags(this.config)[flag] === true;
    throw new ServiceUnavailableException({
      code: enabled ? 'PROXY_PHASE_NOT_READY' : 'PROXY_FEATURE_DISABLED',
      message: 'Proxy management is not enabled in this release',
    });
  }
}
