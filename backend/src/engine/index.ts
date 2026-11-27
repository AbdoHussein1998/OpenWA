// Engine public surface for code outside src/engine: re-exported here so modules never reach into
// adapters/ internals. Intentionally narrow — add a symbol only when an outside consumer needs it.
export { BaileysStoredMessage } from './adapters/baileys-stored-message.entity';
export { inboundMediaMaxBytes } from './adapters/inbound-media-cap';
export type { EngineProvider, EngineCreateOptions } from './interfaces/engine-provider.interface';
export type { EngineInstanceRuntime, EngineRetirementHandle, RetirementOutcome } from './interfaces/engine-runtime.interface';
export type { EngineAuthStorage, EngineAuthPurgeReservation } from './interfaces/engine-auth-storage.interface';
