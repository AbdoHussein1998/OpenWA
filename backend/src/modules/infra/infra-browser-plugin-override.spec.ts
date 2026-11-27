import { hasPersistedWwebjsBrowserOverride } from './infra-browser-plugin-override';

const storage = (config: Record<string, unknown> | null) => ({
  getPluginConfig: () => config,
});

describe('plugin browser override detection', () => {
  it('permits absent plugin config or unrelated persisted settings', () => {
    expect(hasPersistedWwebjsBrowserOverride()).toBe(false);
    expect(hasPersistedWwebjsBrowserOverride(storage(null))).toBe(false);
    expect(hasPersistedWwebjsBrowserOverride(storage({ puppeteer: { headless: true } }))).toBe(false);
  });

  it.each([
    { browser: { type: 'brave' } },
    { browser: { executablePath: '/usr/bin/brave' } },
    { brave: { profileBasePath: './profiles' } },
    { puppeteer: { executablePath: '/usr/bin/brave' } },
  ])('flags persisted browser-affecting override: %j', config => {
    expect(hasPersistedWwebjsBrowserOverride(storage(config))).toBe(true);
  });
});
