import type { IEnginePlugin, PluginManifest } from '../../core/plugins';
import type { EffectiveNetworkConfig, NetworkProxyProtocol, RouteAdmissionCheck } from '../network/effective-network-config';
import type { EngineAuthStorage } from './engine-auth-storage.interface';
import type { EngineRuntimeAttemptIdentity, EngineRuntimeDescriptor, RetirementOutcome } from './engine-runtime.interface';
import type { IWhatsAppEngine } from './whatsapp-engine.interface';

export const ENGINE_PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface EngineCreateOptions {
  /** Session name, used as the auth namespace key. */
  sessionId: string;
  /** Database UUID, used as the key for relational stores. */
  dbSessionId: string;
  network?: EffectiveNetworkConfig;
  bindLaunch?: (browserId:string)=>Promise<void>;
  runtimeIncarnation?: string;
  requireSavedProfile?: boolean;
  preserveProfile?: boolean;
  assertRouteCurrent?: RouteAdmissionCheck;
  proxyUrl?: string;
  proxyType?: NetworkProxyProtocol;
}

export interface EngineProvider extends IEnginePlugin {
  readonly manifest: PluginManifest;
  readonly authStorage: EngineAuthStorage;
  create(options: EngineCreateOptions): IWhatsAppEngine;
  /** Missing means ineligible for the current proxy admission and runtime ledger. */
  readRuntime?(): EngineRuntimeDescriptor;
  /** Cross-process recovery requires trusted containment proof. */
  recoverRuntime(attempt: EngineRuntimeAttemptIdentity): Promise<RetirementOutcome>;
}
