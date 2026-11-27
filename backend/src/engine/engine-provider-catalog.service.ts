import { Inject, Injectable } from '@nestjs/common';
import { PluginType } from '../core/plugins';
import { ENGINE_PROVIDER_ID, type EngineProvider } from './interfaces/engine-provider.interface';

export const ENGINE_PROVIDERS = Symbol('ENGINE_PROVIDERS');

@Injectable()
export class EngineProviderCatalog {
  private readonly providers = new Map<string, EngineProvider>();

  constructor(@Inject(ENGINE_PROVIDERS) providers: readonly EngineProvider[]) {
    for (const provider of providers) {
      const id = provider?.manifest?.id;
      if (typeof id !== 'string' || !ENGINE_PROVIDER_ID.test(id) ||
          provider.type !== PluginType.ENGINE || provider.manifest.type !== PluginType.ENGINE ||
          typeof provider.manifest.name !== 'string' || !provider.manifest.name.trim() ||
          typeof provider.create !== 'function' || typeof provider.createEngine !== 'function' ||
          typeof provider.getFeatures !== 'function' || typeof provider.recoverRuntime !== 'function' ||
          typeof provider.authStorage?.reservePurge !== 'function' ||
          (provider.readRuntime !== undefined && typeof provider.readRuntime !== 'function')) {
        throw new Error('Invalid WhatsApp engine provider registration');
      }
      if (this.providers.has(id)) throw new Error(`Duplicate WhatsApp engine provider '${id}'`);
      this.providers.set(id, provider);
    }
  }

  list(): readonly EngineProvider[] {
    return [...this.providers.values()];
  }

  require(id: string): EngineProvider {
    const provider = this.providers.get(id);
    if (!provider) throw new Error(`ENGINE_TYPE '${id}' is not a registered WhatsApp engine provider`);
    return provider;
  }
}
