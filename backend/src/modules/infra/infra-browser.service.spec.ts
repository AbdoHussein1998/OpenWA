import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { BrowserManager } from '../../engine/browser/browser.manager';
import { recordPinnedEnvKeys } from '../../config/env-precedence';
import { readGeneratedEnv } from './generated-env';
import { InfraBrowserService } from './infra-browser.service';

jest.mock('./generated-env', () => ({ readGeneratedEnv: jest.fn() }));

const saved = readGeneratedEnv as jest.MockedFunction<typeof readGeneratedEnv>;
const config = {
  get: (key: string, fallback?: unknown) => ({
    'engine.browser.type': 'brave',
    'engine.browser.executablePath': undefined,
    'engine.browser.profileBasePath': undefined,
    'engine.brave.profileBasePath': './data/brave-profiles',
  } as Record<string, unknown>)[key] ?? fallback,
};

const makeService = (): InfraBrowserService =>
  new InfraBrowserService(config as never, new BrowserManager());

describe('InfraBrowserService: pending restart vs pinned configuration', () => {
  beforeEach(() => {
    saved.mockReturnValue({});
    recordPinnedEnvKeys({});
  });
  afterEach(() => recordPinnedEnvKeys({}));

  it('starts with Brave and no pending restart', () => {
    expect(makeService().getSelection()).toEqual({
      running: { type: 'brave', executablePath: '', profileBasePath: './data/brave-profiles' },
      configured: { type: 'brave', executablePath: '', profileBasePath: './data/brave-profiles' },
      pendingRestart: false, envPinned: [], activation: 'restart-required', blockedByPluginOverride: false,
    });
  });

  it('reports a just-saved driver change as pending, without touching the running type', () => {
    saved.mockReturnValue({ BROWSER_TYPE: 'chromium', BROWSER_PROFILE_BASE_PATH: './new-root' });
    const view = makeService().getSelection();
    expect(view.running.type).toBe('brave');
    expect(view.configured.type).toBe('chromium');
    expect(view.configured.profileBasePath).toBe('./new-root');
    expect(view.pendingRestart).toBe(true);
  });

  it('host-pinned BROWSER_TYPE wins over saved file and is reported as pinned', () => {
    const previous = process.env.BROWSER_TYPE;
    try {
      process.env.BROWSER_TYPE = 'brave';
      recordPinnedEnvKeys({ BROWSER_TYPE: 'brave' });
      saved.mockReturnValue({ BROWSER_TYPE: 'chromium' });
      const view = makeService().getSelection();
      expect(view.configured.type).toBe('brave');
      expect(view.envPinned).toEqual(['BROWSER_TYPE']);
      expect(view.pendingRestart).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.BROWSER_TYPE;
      else process.env.BROWSER_TYPE = previous;
    }
  });
});

describe('InfraBrowserService: filesystem-only browser validation', () => {
  let root: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'openwa-browser-probe-'));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('accepts a matching executable regular file, without launching it', async () => {
    const file = path.join(root, 'chromium');
    await fs.writeFile(file, 'test fixture; never execute this file');
    await fs.chmod(file, 0o755);
    const service = makeService();
    expect(await service.probe({ type: 'chromium', executablePath: file })).toEqual({
      type: 'chromium', available: true, executablePath: file, check: 'filesystem-only',
    });
  });

  it('rejects a cross-vendor executable even when the file exists', async () => {
    const file = path.join(root, 'brave');
    await fs.writeFile(file, 'fixture');
    await fs.chmod(file, 0o755);
    const result = await makeService().probe({ type: 'chromium', executablePath: file });
    expect(result.available).toBe(false);
    expect(result.reason).toMatch(/does not match Chromium/i);
  });

  it('rejects a missing explicit executable instead of falling back to an installed browser', async () => {
    const result = await makeService().probe({ type: 'chromium', executablePath: path.join(root, 'chromium') });
    expect(result.available).toBe(false);
    expect(result.executablePath).toBeUndefined();
  });

  it('rejects invalid profile paths and never opens the profile', async () => {
    const result = await makeService().probe({ type: 'chromium', profileBasePath: '../foo\nBAR=bad' });
    expect(result.available).toBe(false);
    expect(result.reason).toBe('Invalid profile base path');
  });
});

describe('InfraBrowserService: plugin precedence protection', () => {
  it('warns when the built-in WhatsApp engine has a persisted browser override', () => {
    saved.mockReturnValue({ BROWSER_TYPE: 'chromium' });
    recordPinnedEnvKeys({});
    const service = new InfraBrowserService(config as never, new BrowserManager(), {
      getPluginConfig: () => ({ browser: { type: 'brave' } }),
    } as never);
    expect(service.getSelection().blockedByPluginOverride).toBe(true);
    recordPinnedEnvKeys({});
  });
});
