import { DEFAULT_BROWSER_ID } from '../../engine/browser/browser-defaults';
import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs/promises';
import { constants as fsConstants } from 'fs';
import { BrowserManager } from '../../engine/browser/browser.manager';
import type { BrowserType } from '../../engine/browser/browser.types';
import { BLANK_SHADOWED_ENV_KEYS, isEnvPinned } from '../../config/env-precedence';
import { readGeneratedEnv } from './generated-env';
import { PluginStorageService } from '../../core/plugins/plugin-storage.service';
import { hasPersistedWwebjsBrowserOverride } from './infra-browser-plugin-override';

/** Infrastructure configuration only. Never starts a browser or modifies a live profile. */
export interface BrowserConfigurationView {
  type: string;
  /** Empty means driver discovery; not the historical BRAVE_EXECUTABLE fallback. */
  executablePath: string;
  profileBasePath: string;
}

export interface BrowserSelectionView {
  running: BrowserConfigurationView;
  configured: BrowserConfigurationView;
  pendingRestart: boolean;
  envPinned: string[];
  activation: 'restart-required';
  /** A plugin config takes precedence at engine creation, so Infrastructure must not promise activation. */
  blockedByPluginOverride: boolean;
}

export interface BrowserProbeResult {
  type: BrowserType;
  available: boolean;
  executablePath?: string;
  reason?: string;
  /** Filesystem probe only: no Chromium/CDP/WhatsApp launch or version guarantee. */
  check: 'filesystem-only';
}

export interface BrowserValidationRequest {
  type: BrowserType;
  executablePath?: string;
  profileBasePath?: string;
}

const BROWSER_ENV_KEYS = [
  'BROWSER_TYPE', 'BROWSER_EXECUTABLE_PATH', 'BROWSER_PROFILE_BASE_PATH',
] as const;

@Injectable()
export class InfraBrowserService {
  constructor(
    private readonly configService: ConfigService,
    private readonly browserManager: BrowserManager,
    @Optional() private readonly pluginStorage?: PluginStorageService,
  ) {}

  /**
   * A just-saved value does not change the running process. The configured view mirrors
   * /infra/config's env-precedence contract, including pinned project/host overrides.
   */
  getSelection(): BrowserSelectionView {
    const saved = readGeneratedEnv();
    const effective = (key: string): string | undefined => {
      const env = isEnvPinned(key) ? process.env[key] : undefined;
      if (env !== undefined && (env.trim() || !BLANK_SHADOWED_ENV_KEYS.includes(key))) {
        return env;
      }
      return saved[key];
    };

    const legacyProfileBasePath = this.configService.get<string>(
      'engine.brave.profileBasePath', './data/brave-profiles',
    );
    const running: BrowserConfigurationView = {
      type: this.configService.get<string>('engine.browser.type', DEFAULT_BROWSER_ID) || DEFAULT_BROWSER_ID,
      executablePath: this.configService.get<string>('engine.browser.executablePath') || '',
      profileBasePath: this.configService.get<string>('engine.browser.profileBasePath') || legacyProfileBasePath,
    };
    const configured: BrowserConfigurationView = {
      type: effective('BROWSER_TYPE') || DEFAULT_BROWSER_ID,
      executablePath: effective('BROWSER_EXECUTABLE_PATH') || '',
      profileBasePath: effective('BROWSER_PROFILE_BASE_PATH') || legacyProfileBasePath,
    };
    return {
      running,
      configured,
      pendingRestart: BROWSER_ENV_KEYS.some(key => {
        switch (key) {
          case 'BROWSER_TYPE': return configured.type !== running.type;
          case 'BROWSER_EXECUTABLE_PATH': return configured.executablePath !== running.executablePath;
          case 'BROWSER_PROFILE_BASE_PATH': return configured.profileBasePath !== running.profileBasePath;
        }
      }),
      envPinned: BROWSER_ENV_KEYS.filter(isEnvPinned),
      activation: 'restart-required',
      blockedByPluginOverride: hasPersistedWwebjsBrowserOverride(this.pluginStorage),
    };
  }

  /**
   * Discover or validate a trusted *driver's* executable on THIS backend host.
   * Does not execute an untrusted file, use a user-supplied executable as a
   * fallback for another driver, acquire a profile lease or start Puppeteer.
   */
  async probe(input: BrowserValidationRequest): Promise<BrowserProbeResult> {
    if (!this.browserManager.has(input.type)) {
      // DTO already rejects this on HTTP input, but keep the service boundary safe.
      return { type: input.type, available: false, reason: 'Unsupported browser driver', check: 'filesystem-only' };
    }
    const override = input.executablePath?.trim();
    if (input.executablePath !== undefined && input.executablePath && !override) {
      return { type: input.type, available: false, reason: 'Executable path must not contain only whitespace', check: 'filesystem-only' };
    }
    if (override && /[\r\n\0]/.test(override)) {
      return { type: input.type, available: false, reason: 'Executable path contains invalid control characters', check: 'filesystem-only' };
    }
    if (input.profileBasePath !== undefined &&
        (input.profileBasePath.trim() === '' || /[\r\n\0]/.test(input.profileBasePath))) {
      return { type: input.type, available: false, reason: 'Invalid profile base path', check: 'filesystem-only' };
    }
    const driver = this.browserManager.resolve(input.type);
    try {
      const resolved = await driver.resolveExecutablePath({
        executablePath: override || undefined,
        strictExecutablePath: Boolean(override),
      });
      // Brave's legacy auto-discovery accepts an accessible candidate. The probe
      // must additionally require a regular executable file and vendor identity.
      if (!driver.matchesExecutable(resolved)) throw new Error('Executable does not match the selected browser driver');
      if (!(await fs.stat(resolved)).isFile()) throw new Error('Executable is not a regular file');
      await fs.access(resolved, fsConstants.X_OK);
      return { type: input.type, available: true, executablePath: resolved, check: 'filesystem-only' };
    } catch (error) {
      return {
        type: input.type,
        available: false,
        reason: error instanceof Error ? error.message : 'Browser executable could not be validated',
        check: 'filesystem-only',
      };
    }
  }
}
