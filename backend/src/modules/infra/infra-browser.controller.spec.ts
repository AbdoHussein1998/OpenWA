import { InfraBrowserController } from './infra-browser.controller';
import { BrowserManager } from '../../engine/browser/browser.manager';

it('lists built-in drivers and their independent probes without activating a browser', async () => {
  const registry = new BrowserManager();
  const service = {
    probe: jest.fn(async ({ type }: { type: string }) => ({ type, available: false, check: 'filesystem-only' })),
    getSelection: jest.fn(() => ({
      running: { type: 'brave' }, configured: { type: 'chromium' }, pendingRestart: true,
      envPinned: [], activation: 'restart-required',
    })),
  };
  const controller = new InfraBrowserController(registry, service as never);
  const result = await controller.getBrowsers();
  expect(result.drivers.map(driver => driver.type)).toEqual(['brave', 'chromium']);
  expect(result.selection.pendingRestart).toBe(true);
  expect(service.probe).toHaveBeenCalledTimes(2);
});

it('validation is forwarded only to the non-mutating probe', async () => {
  const service = { probe: jest.fn(async () => ({ available: false })) };
  const controller = new InfraBrowserController(new BrowserManager(), service as never);
  await controller.validateBrowser({ type: 'chromium', executablePath: '/invalid' });
  expect(service.probe).toHaveBeenCalledWith({ type: 'chromium', executablePath: '/invalid' });
});

it('exposes the unified catalog without probing or activating browsers', async () => {
  const manager = new BrowserManager();
  const probe = jest.fn();
  const controller = new InfraBrowserController(manager, { probe } as never);
  const result = await controller.getCatalog();
  expect(result.generation).toBe(manager.snapshot().generation);
  expect(result.entries.map(entry => entry.descriptor.reference.providerId)).toEqual(['brave', 'chromium']);
  expect(result.stale).toBe(false);
  expect(probe).not.toHaveBeenCalled();
});
