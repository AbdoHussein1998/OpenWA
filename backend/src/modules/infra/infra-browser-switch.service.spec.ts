import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserSwitchGate } from '../../engine/browser/browser-switch-gate';
import { BrowserProfileManager } from '../../engine/browser/browser-profile.manager';
import { recordPinnedEnvKeys } from '../../config/env-precedence';
import { SessionStatus } from '../session/entities/session.entity';
import { InfraBrowserSwitchService } from './infra-browser-switch.service';

// Some backend service imports transitively load archiver v8, which is ESM-only in Jest CJS mode.
jest.mock('archiver', () => ({ default: jest.fn() }));

describe('InfraBrowserSwitchService controlled single-node migration', () => {
  let originalCwd: string;
  let home: string;
  let oldRoot: string;
  let newRoot: string;
  let gate: BrowserSwitchGate;
  let sessions: { getActiveSessionIds: jest.Mock; stop: jest.Mock; start: jest.Mock; isActive: jest.Mock };
  let browsers: { getSelection: jest.Mock; probe: jest.Mock };
  let shutdown: { shutdown: jest.Mock };
  let repository: { find: jest.Mock };
  let service: InfraBrowserSwitchService;

  beforeEach(async () => {
    originalCwd = process.cwd();
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'openwa-phase5-switch-'));
    process.chdir(home);
    oldRoot = path.join(home, 'old-profiles');
    newRoot = path.join(home, 'new-profiles');
    await fs.mkdir(path.join(oldRoot, 'account-a'), { recursive: true });
    await fs.writeFile(path.join(oldRoot, 'account-a', 'Cookies'), 'original-auth');
    recordPinnedEnvKeys({});
    gate = new BrowserSwitchGate();
    sessions = {
      getActiveSessionIds: jest.fn().mockReturnValue([]),
      stop: jest.fn().mockResolvedValue(undefined),
      start: jest.fn().mockResolvedValue(undefined),
      isActive: jest.fn().mockReturnValue(true),
    };
    browsers = {
      getSelection: jest.fn().mockReturnValue({
        running: { type: 'brave', executablePath: '', profileBasePath: oldRoot },
        configured: { type: 'chromium', executablePath: '', profileBasePath: newRoot },
        pendingRestart: true, envPinned: [], blockedByPluginOverride: false,
      }),
      probe: jest.fn().mockResolvedValue({ type: 'chromium', available: true, check: 'filesystem-only' }),
    };
    shutdown = { shutdown: jest.fn() };
    repository = { find: jest.fn().mockResolvedValue([{
      id: 'id-a', name: 'account-a', status: SessionStatus.READY,
      nodeId: null, leaseExpiresAt: null,
    }]) };
    service = new InfraBrowserSwitchService(
      browsers as never, sessions as never, { nodeId: 'only-node' } as never,
      gate, shutdown as never, { get: () => 'whatsapp-web.js' } as never,
      repository as never,
    );
    jest.spyOn(BrowserProfileManager.prototype, 'assertProfileUnlocked').mockResolvedValue(undefined);
    jest.spyOn(BrowserProfileManager.prototype, 'assertNoConflictingBrowserProcesses').mockResolvedValue(undefined);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    recordPinnedEnvKeys({});
    process.chdir(originalCwd);
    await fs.rm(home, { recursive: true, force: true });
  });

  it('clones profile without moving original and retains admission fence during restart grace', async () => {
    const outcome = await service.activate('copy', true);
    expect(outcome.accepted).toBe(true);
    expect(shutdown.shutdown).toHaveBeenCalledTimes(1);
    expect(gate.draining).toBe(true);
    expect(await fs.readFile(path.join(newRoot, 'account-a', 'Cookies'), 'utf8')).toBe('original-auth');
    expect(await fs.readFile(path.join(oldRoot, 'account-a', 'Cookies'), 'utf8')).toBe('original-auth');
    expect(service.getStatus().phase).toBe('restarting');
    expect(() => service.assertLegacyRestartAllowed()).toThrow(/Browser switch is restarting/);
  });

  it('records immutable provider pins alongside the existing recovery profile roots', async () => {
    await service.activate('copy', true);
    const journal = JSON.parse(await fs.readFile(path.join(home, 'data', '.browser-switch.json'), 'utf8'));
    expect(journal.journalVersion).toBe(2);
    expect(journal.previousProvider.reference).toMatchObject({
      providerId: 'brave', origin: 'built-in', version: 'built-in',
    });
    expect(journal.targetProvider.reference).toMatchObject({
      providerId: 'chromium', origin: 'built-in', version: 'built-in',
    });
    expect(journal.previous.profileBasePath).toBe(oldRoot);
    expect(journal.target.profileBasePath).toBe(newRoot);
  });

  it('fails closed on a forged target provider pin instead of treating it as verified', async () => {
    await service.activate('copy', true);
    const pathname = path.join(home, 'data', '.browser-switch.json');
    const journal = JSON.parse(await fs.readFile(pathname, 'utf8'));
    journal.targetProvider.reference.version = '999.0.0';
    await fs.writeFile(pathname, JSON.stringify(journal));
    expect(() => service.getStatus()).toThrow(/recovery journal is invalid/);
  });

  it('rejects an unregistered browser before draining or copying profiles', async () => {
    browsers.getSelection.mockReturnValueOnce({
      running: { type: 'brave', executablePath: '', profileBasePath: oldRoot },
      configured: { type: 'obscura', executablePath: '', profileBasePath: newRoot },
      pendingRestart: true, envPinned: [], blockedByPluginOverride: false,
    });
    await expect(service.activate('copy', true)).rejects.toThrow(/not registered/);
    expect(sessions.stop).not.toHaveBeenCalled();
    expect(shutdown.shutdown).not.toHaveBeenCalled();
    expect(gate.draining).toBe(false);
  });

  it('refuses a nested destination before stopping any sessions', async () => {
    browsers.getSelection.mockReturnValueOnce({
      running: { type: 'brave', executablePath: '', profileBasePath: oldRoot },
      configured: { type: 'chromium', executablePath: '', profileBasePath: path.join(oldRoot, 'new') },
      pendingRestart: true, envPinned: [], blockedByPluginOverride: false,
    });
    await expect(service.activate('copy', true)).rejects.toThrow(/separate/);
    expect(sessions.stop).not.toHaveBeenCalled();
    expect(shutdown.shutdown).not.toHaveBeenCalled();
    expect(gate.draining).toBe(false);
  });

  it('refuses a live foreign-node owner and keeps source data intact', async () => {
    repository.find.mockResolvedValueOnce([{
      id: 'foreign', nodeId: 'another-node', leaseExpiresAt: new Date(Date.now() + 60_000),
    }]);
    await expect(service.activate('copy', true)).rejects.toThrow(/foreign-node/);
    expect(sessions.stop).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(oldRoot, 'account-a', 'Cookies'), 'utf8')).toBe('original-auth');
  });

  it('retains durable recovery intent and blocks new starts after a failed drain', async () => {
    sessions.getActiveSessionIds.mockReturnValueOnce(['id-a']);
    sessions.stop.mockRejectedValueOnce(new Error('teardown refused'));
    await expect(service.activate('copy', true)).rejects.toThrow('teardown refused');
    expect(gate.draining).toBe(false);
    expect(service.getStatus().phase).toBe('prepared');
    expect(() => gate.reserveStart()).toThrow();
    expect(sessions.start).not.toHaveBeenCalled();
    expect(shutdown.shutdown).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(oldRoot, 'account-a', 'Cookies'), 'utf8')).toBe('original-auth');
  });

  it('refuses an unavailable target before stopping sessions or touching the source profile', async () => {
    browsers.probe.mockResolvedValueOnce({ type: 'chromium', available: false, reason: 'binary missing' });
    await expect(service.activate('copy', true)).rejects.toThrow(/Browser executable preflight failed/);
    expect(sessions.stop).not.toHaveBeenCalled();
    expect(shutdown.shutdown).not.toHaveBeenCalled();
    expect(gate.draining).toBe(false);
    expect(await fs.readFile(path.join(oldRoot, 'account-a', 'Cookies'), 'utf8'))
      .toBe('original-auth');
  });

  it('refuses activation while a session start holds an in-flight reservation', async () => {
    const finishStart = gate.reserveStart();
    try {
      await expect(service.activate('copy', true)).rejects.toThrow(/in flight/);
      expect(sessions.stop).not.toHaveBeenCalled();
      expect(shutdown.shutdown).not.toHaveBeenCalled();
      expect(gate.draining).toBe(false);
    } finally {
      finishStart();
    }
    expect(await fs.readFile(path.join(oldRoot, 'account-a', 'Cookies'), 'utf8'))
      .toBe('original-auth');
  });

  it('fails closed on an unreadable switch journal rather than treating it as idle', async () => {
    await fs.mkdir(path.join(home, 'data'), { recursive: true });
    await fs.writeFile(path.join(home, 'data', '.browser-switch.json'), '{broken-json');
    expect(() => service.getStatus()).toThrow(/recovery journal is invalid/);
    await expect(service.activate('copy', true)).rejects.toThrow(/recovery journal is invalid/);
    expect(sessions.stop).not.toHaveBeenCalled();
    expect(shutdown.shutdown).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(oldRoot, 'account-a', 'Cookies'), 'utf8'))
      .toBe('original-auth');
  });

  it('refuses oversized recovery journals, preserving the last configured session state', async () => {
    await fs.mkdir(path.join(home, 'data'), { recursive: true });
    await fs.writeFile(path.join(home, 'data', '.browser-switch.json'), 'x'.repeat(65 * 1024));
    expect(() => service.getStatus()).toThrow(/recovery journal is invalid/);
    await expect(service.activate('copy', true)).rejects.toThrow(/recovery journal is invalid/);
    expect(sessions.stop).not.toHaveBeenCalled();
  });

  it('refuses journal paths whose parent is a symlink before touching session state', async () => {
    const realData = path.join(home, 'real-data');
    await fs.mkdir(realData);
    await fs.writeFile(path.join(realData, '.browser-switch.json'), '{}');
    await fs.symlink(realData, path.join(home, 'data'), 'dir');
    expect(() => service.getStatus()).toThrow(/recovery journal is invalid/);
    await expect(service.activate('copy', true)).rejects.toThrow(/recovery journal is invalid/);
    expect(sessions.stop).not.toHaveBeenCalled();
  });

  it('rolls back to previous configuration without overwriting either profile tree', async () => {
    const activated = await service.activate('copy', true);
    expect(activated.accepted).toBe(true);
    // Simulate the new process after restart (the original in-process gate is gone).
    gate.end(activated.operationId);
    const target = browsers.getSelection().configured;
    browsers.getSelection.mockReturnValue({
      running: target, configured: target, pendingRestart: false,
      envPinned: [], blockedByPluginOverride: false,
    });
    await expect(service.verify()).resolves.toMatchObject({ phase: 'verified' });
    const result = await service.rollback(true);
    expect(result.accepted).toBe(true);
    expect(shutdown.shutdown).toHaveBeenCalledTimes(2);
    const env = await fs.readFile(path.join(home, 'data', '.env.generated'), 'utf8');
    expect(env).toContain('BROWSER_TYPE=brave');
    expect(env).toContain(`BROWSER_PROFILE_BASE_PATH=${oldRoot}`);
    expect(await fs.readFile(path.join(oldRoot, 'account-a', 'Cookies'), 'utf8'))
      .toBe('original-auth');
    expect(await fs.readFile(path.join(newRoot, 'account-a', 'Cookies'), 'utf8'))
      .toBe('original-auth');
  });

  it('refuses activation without explicit single-node confirmation', async () => {
    await expect(service.activate('copy', false)).rejects.toThrow(/single-node/);
    expect(sessions.stop).not.toHaveBeenCalled();
  });

  it('enables verification only after booting the target and checking READY sessions', async () => {
    sessions.getActiveSessionIds.mockReturnValueOnce(['id-a']).mockReturnValue([]);
    const activated = await service.activate('fresh', true);
    gate.end(activated.operationId);
    // Simulate the next process boot, with the configured browser now running.
    const next = browsers.getSelection().configured;
    browsers.getSelection.mockReturnValue({
      running: next, configured: next, pendingRestart: false, envPinned: [], blockedByPluginOverride: false,
    });
    expect(service.getStatus().phase).toBe('awaiting-verification');
    await expect(service.verify()).resolves.toMatchObject({ phase: 'verified' });
    expect(service.getStatus().phase).toBe('verified');
    expect(await fs.readFile(path.join(oldRoot, 'account-a', 'Cookies'), 'utf8')).toBe('original-auth');
  });
});
