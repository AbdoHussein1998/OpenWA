import { BadRequestException } from '@nestjs/common';
import { applyEngineSection, type ConfigSectionContext } from './config-sections';

const configFactory = {} as never;
const context = (): ConfigSectionContext => ({ updates: {}, staleKeys: new Set(), profiles: [] });

describe('Infrastructure browser selection persistence', () => {
  it('writes a selected built-in browser without changing WhatsApp engine', () => {
    const ctx = context();
    applyEngineSection({ browserType: 'chromium' }, {}, ctx, configFactory);
    expect(ctx.updates).toEqual({ BROWSER_TYPE: 'chromium' });
  });

  it('preserves browser keys for unrelated partial engine changes', () => {
    const ctx = context();
    applyEngineSection({ headless: false }, { BROWSER_TYPE: 'chromium' }, ctx, configFactory);
    expect(ctx.updates).toEqual({ PUPPETEER_HEADLESS: 'false' });
    expect(ctx.staleKeys.size).toBe(0);
  });

  it('clears the explicit executable/profile overrides only when submitted empty', () => {
    const ctx = context();
    applyEngineSection({ browserExecutablePath: '', browserProfileBasePath: '' }, {
      BROWSER_TYPE: 'chromium',
      BROWSER_EXECUTABLE_PATH: '/usr/bin/chromium',
      BROWSER_PROFILE_BASE_PATH: '/old',
    }, ctx, configFactory);
    expect([...ctx.staleKeys].sort()).toEqual(['BROWSER_EXECUTABLE_PATH', 'BROWSER_PROFILE_BASE_PATH']);
  });

  it('rejects invalid browser driver (even when DTO validation is bypassed)', () => {
    expect(() => applyEngineSection({ browserType: 'chrome' as never }, {}, context(), configFactory))
      .toThrow(BadRequestException);
  });

  it('rejects switching browsers with a leftover cross-vendor executable override', () => {
    expect(() => applyEngineSection({ browserType: 'chromium' }, {
      BROWSER_TYPE: 'brave', BROWSER_EXECUTABLE_PATH: '/opt/brave/brave',
    }, context(), configFactory)).toThrow(BadRequestException);
  });

  it('allows switching when the stale override is cleared in the same save', () => {
    const ctx = context();
    applyEngineSection({ browserType: 'chromium', browserExecutablePath: '' }, {
      BROWSER_TYPE: 'brave', BROWSER_EXECUTABLE_PATH: '/opt/brave/brave',
    }, ctx, configFactory);
    expect(ctx.updates.BROWSER_TYPE).toBe('chromium');
    expect(ctx.staleKeys.has('BROWSER_EXECUTABLE_PATH')).toBe(true);
  });

  it('accepts an explicit Chromium binary name but never launches the executable', () => {
    const ctx = context();
    applyEngineSection({ browserType: 'chromium', browserExecutablePath: '/usr/bin/chromium' }, {}, ctx, configFactory);
    expect(ctx.updates).toEqual({ BROWSER_TYPE: 'chromium', BROWSER_EXECUTABLE_PATH: '/usr/bin/chromium' });
  });
});
