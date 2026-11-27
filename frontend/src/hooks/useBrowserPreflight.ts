import { useRef, useState } from 'react';
import { infraApi, type BrowserProbeResult, type BrowserValidationRequest } from '../services/api';
import type { EngineConfig } from './useInfraConfigForm';

/** Converts the editable form to the Phase 3 preflight DTO without sending an invalid empty profile path. */
export const browserDraft = (engine: EngineConfig): BrowserValidationRequest => ({
  type: engine.browserType,
  executablePath: engine.browserExecutablePath || undefined,
  profileBasePath: engine.browserProfileBasePath || undefined,
});

/** A validation is valid only for the exact inputs that were submitted. */
export const browserValidationKey = (config: BrowserValidationRequest): string =>
  JSON.stringify([config.type, config.executablePath ?? '', config.profileBasePath ?? '']);

export interface BrowserPreflightView {
  key: string;
  result: BrowserProbeResult;
}

/** No executable is launched; the backend checks only filesystem availability and driver identity. */
export function useBrowserPreflight() {
  const [checking, setChecking] = useState(false);
  const [lastCheck, setLastCheck] = useState<BrowserPreflightView | null>(null);
  const serial = useRef(0);

  const validate = async (config: BrowserValidationRequest): Promise<BrowserProbeResult> => {
    const current = ++serial.current;
    const key = browserValidationKey(config);
    setChecking(true);
    try {
      const result = await infraApi.validateBrowser(config);
      if (serial.current === current) setLastCheck({ key, result });
      return result;
    } catch (error) {
      const result: BrowserProbeResult = {
        type: config.type,
        available: false,
        reason: error instanceof Error ? error.message : 'Browser validation request failed',
        check: 'filesystem-only',
      };
      if (serial.current === current) setLastCheck({ key, result });
      throw error;
    } finally {
      if (serial.current === current) setChecking(false);
    }
  };

  return { checking, lastCheck, validate };
}
