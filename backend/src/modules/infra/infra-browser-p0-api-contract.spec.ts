import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import { REQUIRED_ROLE_KEY, UNSCOPED_KEY } from '../auth/decorators/auth.decorators';
import { BrowserManager } from '../../engine/browser/browser.manager';
import { InfraBrowserController } from './infra-browser.controller';
import { InfraBrowserActivationController } from './infra-browser-activation.controller';
import { InfraBrowserV2ActivationController } from './infra-browser-v2-activation.controller';
import { InfraBrowserSwitchController } from './infra-browser-switch.controller';

/** P0 endpoint freeze: these routes and ADMIN/unscoped protections must survive the refactor. */
describe('P0 browser Infrastructure public route and security contracts', () => {
  const routes = [
    { controller: InfraBrowserController, base: 'infra', method: 'getBrowsers', path: 'browsers', verb: RequestMethod.GET },
    { controller: InfraBrowserController, base: 'infra', method: 'validateBrowser', path: 'browsers/validate', verb: RequestMethod.POST },
    { controller: InfraBrowserSwitchController, base: 'infra/browsers/switch', method: 'status', path: 'status', verb: RequestMethod.GET },
    { controller: InfraBrowserActivationController, base: 'infra/browsers', method: 'activate', path: 'activate', verb: RequestMethod.POST },
    { controller: InfraBrowserSwitchController, base: 'infra/browsers/switch', method: 'verify', path: 'verify', verb: RequestMethod.POST },
    { controller: InfraBrowserSwitchController, base: 'infra/browsers/switch', method: 'rollback', path: 'rollback', verb: RequestMethod.POST },
  ] as const;

  it.each(routes)('preserves $verb $base/$path and its admin scope', ({ controller, base, method, path, verb }) => {
    const handler = (controller.prototype as unknown as Record<string, Function>)[method];
    expect(handler).toBeDefined();
    expect(Reflect.getMetadata(PATH_METADATA, controller)).toBe(base);
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(path);
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(verb);
    expect(Reflect.getMetadata(UNSCOPED_KEY, controller)).toBe(true);
    expect(Reflect.getMetadata(REQUIRED_ROLE_KEY, handler)).toBe(ApiKeyRole.ADMIN);
  });

  it('removes the two superseded new-switch handlers but retains recovery', () => {
    expect(Object.hasOwn(InfraBrowserSwitchController.prototype, 'activate')).toBe(false);
    expect(Object.hasOwn(InfraBrowserV2ActivationController.prototype, 'activate')).toBe(false);
    expect(typeof InfraBrowserSwitchController.prototype.rollback).toBe('function');
    expect(typeof InfraBrowserV2ActivationController.prototype.rollback).toBe('function');
  });

  it('preserves discovery response shape and never selects or launches a driver', async () => {
    const manager = new BrowserManager();
    const selection = {
      running: { type: 'brave', executablePath: '', profileBasePath: './data/brave-profiles' },
      configured: { type: 'chromium', executablePath: '', profileBasePath: './data/chromium-profiles' },
      pendingRestart: true, envPinned: [], activation: 'restart-required', blockedByPluginOverride: false,
    };
    const probe = jest.fn(async ({ type }: { type: string }) => ({
      type, available: false, reason: 'baseline fixture — no executable', check: 'filesystem-only' as const,
    }));
    const browserService = { probe, getSelection: jest.fn(() => selection) };
    const switchService = { getStatus: jest.fn(() => ({ phase: 'idle' as const })) };
    const response = await new InfraBrowserController(
      manager, browserService as never, switchService as never,
    ).getBrowsers();

    expect(Object.keys(response).sort()).toEqual(['drivers', 'selection', 'switch']);
    expect(response.selection).toEqual(selection);
    expect(response.switch).toEqual({ phase: 'idle' });
    expect(response.drivers.map(item => ({ type: item.type, displayName: item.displayName, source: item.source })))
      .toEqual(manager.list());
    expect(response.drivers.every(item => item.available === false && item.check === 'filesystem-only')).toBe(true);
    expect(probe).toHaveBeenCalledTimes(manager.list().length);
  });

  it('validates a browser without mutating registration, invoking installation, or starting sessions', async () => {
    const probe = jest.fn(async () => ({ type: 'brave', available: false, check: 'filesystem-only' as const }));
    const manager = new BrowserManager();
    const original = manager.list();
    const controller = new InfraBrowserController(manager, { probe } as never);
    expect(await controller.validateBrowser({ type: 'brave', executablePath: '/nonexistent/brave' }))
      .toMatchObject({ type: 'brave', available: false, check: 'filesystem-only' });
    expect(probe).toHaveBeenCalledWith({ type: 'brave', executablePath: '/nonexistent/brave' });
    expect(manager.list()).toEqual(original);
  });

});
