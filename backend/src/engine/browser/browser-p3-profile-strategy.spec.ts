import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { BrowserProfileManager } from './browser-profile.manager';
import { ChromiumUserDataProfileStrategy } from './chromium-profile.strategy';
import { BrowserProfileStrategyFactory } from './browser-profile-strategy.factory';
import { resolveBrowserProfileNamespace } from './browser-profile-namespace';
import type { BrowserPackageReference, BrowserProviderDescriptor } from './contracts';

const builtin: BrowserPackageReference = {
  providerId: 'brave', version: 'built-in', origin: 'built-in',
};
const legacy: BrowserPackageReference = {
  providerId: 'google-chrome', version: 'unversioned-v1', origin: 'legacy-v1-manifest',
};
const installed = (providerId: string, version: string): BrowserPackageReference => ({
  providerId, version, origin: 'installed-package',
});
const descriptor = (profileKind: BrowserProviderDescriptor['profileKind'],
  runtimeKind: BrowserProviderDescriptor['runtimeKind'],
  ref = builtin): BrowserProviderDescriptor => ({
  reference: ref, profileKind, runtimeKind, displayName: 'Browser',
  supportedPlatforms: [], declaredCapabilities: [],
});

describe('P3 browser-independent storage policy', () => {
  let root: string;
  let manager: BrowserProfileManager;
  let strategy: ChromiumUserDataProfileStrategy;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'openwa-p3-profile-'));
    manager = new BrowserProfileManager(root);
    strategy = new ChromiumUserDataProfileStrategy(manager);
    // No real browsers are involved; process enumeration is mocked to prove
    // that lease release retains its existing fail-closed verification surface.
    (manager as unknown as {findSessionBrowserPids: () => Promise<number[]>}).findSessionBrowserPids = async () => [];
    (manager as unknown as {inspectAllProcessRecords: () => Promise<unknown[]>}).inspectAllProcessRecords = async () => [];
  });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

  it('preserves byte-identical Brave and legacy-V1 profile and lock layout', async () => {
    const one = await strategy.allocate('account-a', builtin);
    const two = await strategy.allocate('account-a', legacy);
    expect(one.storagePath).toBe(path.join(root, 'account-a'));
    expect(two.storagePath).toBe(one.storagePath);
    expect(one.namespace).toBe('legacy-shared');
    const lease = await strategy.acquireExclusiveLease(one);
    const owner = JSON.parse(await fs.readFile(path.join(root,
      '.openwa-profile-locks', 'account-a', 'owner.json'), 'utf8')) as {token: string};
    expect(owner.token).toEqual(lease.ownerToken);
    await expect(strategy.acquireExclusiveLease(two)).rejects.toThrow(/locked/);
    await lease.releaseAfterVerifiedStop();
    await expect(manager.assertProfileUnlocked('account-a')).resolves.toBeUndefined();
  });

  it('isolates installed providers and major format versions without manifest-controlled paths', async () => {
    const a = await strategy.allocate('account-a', installed('obscura', '1.2.3'));
    const b = await strategy.allocate('account-a', installed('obscura', '2.0.1'));
    const c = await strategy.allocate('account-a', installed('fortress', '1.2.3'));
    expect(a.storagePath).toBe(path.join(root, '.openwa-provider-profiles', 'obscura', 'format-1', 'account-a'));
    expect(a.storagePath).not.toBe(b.storagePath);
    expect(a.storagePath).not.toBe(c.storagePath);
    await strategy.preflight(a);
    const lease = await strategy.acquireExclusiveLease(a);
    await fs.access(path.join(root, '.openwa-provider-profiles', 'obscura', 'format-1',
      '.openwa-profile-locks', 'account-a', 'owner.json'));
    await lease.releaseAfterVerifiedStop();
  });

  it('rejects path escape, forged allocations and symlinked provider roots', async () => {
    await expect(strategy.allocate('account-a', installed('../foreign', '1.0.0')))
      .rejects.toMatchObject({ code: 'PROFILE_STRATEGY_UNSUPPORTED' });
    await expect(strategy.allocate('../foreign', builtin)).rejects.toThrow(/Unsafe/);
    await expect(strategy.allocate('account-a', installed('vendor', '../1.0.0')))
      .rejects.toMatchObject({ code: 'PROFILE_STRATEGY_UNSUPPORTED' });
    const genuine = await strategy.allocate('account-a', installed('vendor', '1.0.0'));
    await expect(strategy.preflight({ ...genuine, storagePath: path.join(root, 'account-b') }))
      .rejects.toMatchObject({ code: 'PROFILE_STRATEGY_UNSUPPORTED' });
    const folder = path.join(root, '.openwa-provider-profiles');
    const foreign = await fs.mkdtemp(path.join(os.tmpdir(), 'openwa-p3-foreign-'));
    try {
      await fs.symlink(foreign, folder, process.platform === 'win32' ? 'junction' : 'dir');
      await expect(strategy.acquireExclusiveLease(genuine))
        .rejects.toMatchObject({ code: 'PROFILE_STRATEGY_UNSUPPORTED' });
      await expect(fs.readdir(foreign)).resolves.toEqual([]);
    } finally {
      await fs.rm(foreign, { recursive: true, force: true });
    }
  });

  it('requires the exact lease generation before running Chromium-only cleanup', async () => {
    const logger = {warn: jest.fn(), log: jest.fn()};
    const allocation = await strategy.allocate('account-a', builtin);
    const lease = await strategy.acquireExclusiveLease(allocation);
    await expect(strategy.prepareExistingChromiumLaunch('account-a', 'wrong-token', logger as never))
      .rejects.toThrow(/ownership changed/);
    await strategy.prepareExistingChromiumLaunch('account-a', lease.ownerToken, logger as never);
    await lease.releaseAfterVerifiedStop();
  });

  it('retains Chromium Singleton files and the ownership lease if another process uses the profile', async () => {
    const allocation = await strategy.allocate('account-a', builtin);
    const lease = await strategy.acquireExclusiveLease(allocation);
    const file = path.join(root, 'account-a', 'SingletonLock');
    await fs.writeFile(file, 'do-not-delete');
    (manager as unknown as {inspectAllProcessRecords: () => Promise<unknown[]>}).inspectAllProcessRecords =
      async () => [{pid: 45670, parentPid: 1,
        commandLine: `/usr/bin/chromium --user-data-dir=${allocation.storagePath}`}];
    const logger = {warn: jest.fn(), log: jest.fn()};
    await expect(strategy.prepareExistingChromiumLaunch('account-a', lease.ownerToken, logger as never))
      .rejects.toThrow(/BROWSER_PROFILE_IN_USE/);
    expect(await fs.readFile(file, 'utf8')).toBe('do-not-delete');
    await expect(lease.releaseAfterVerifiedStop()).rejects.toThrow(/BROWSER_PROFILE_IN_USE/);
    await expect(manager.assertProfileUnlocked('account-a')).rejects.toThrow(/ownership lock/);
    (manager as unknown as {inspectAllProcessRecords: () => Promise<unknown[]>}).inspectAllProcessRecords =
      async () => [];
    await lease.releaseAfterVerifiedStop();
  });

  it('cannot checkpoint/restore WhatsApp credentials until a verified snapshot implementation exists', async () => {
    const allocation = await strategy.allocate('account-a', builtin);
    await strategy.acquireExclusiveLease(allocation).then(lease => lease.releaseAfterVerifiedStop());
    await fs.writeFile(path.join(root, 'account-a', 'important-auth'), 'preserve-me');
    expect(strategy.checkpointPolicy).toBe('snapshot-required');
    await expect(strategy.checkpoint(allocation)).rejects.toMatchObject({code: 'PROFILE_STRATEGY_UNSUPPORTED'});
    await expect(strategy.restore({profile: allocation, checkpointId: 'untrusted'}, allocation))
      .rejects.toMatchObject({code: 'PROFILE_STRATEGY_UNSUPPORTED'});
    expect(await fs.readFile(path.join(root, 'account-a', 'important-auth'), 'utf8')).toBe('preserve-me');
  });

  it('fails closed for ephemeral and independent runtime activation, including untested installed Chromium', () => {
    const factory = new BrowserProfileStrategyFactory(root);
    const ephemeral = descriptor('ephemeral', 'managed-cdp', installed('obscura', '2.0.0'));
    expect(factory.describe(ephemeral)).toMatchObject({persistent: false, checkpointPolicy: 'unsupported', durableWhatsAppApproved: false});
    expect(() => factory.resolve(ephemeral)).toThrow(/PROFILE_STRATEGY_UNSUPPORTED/);
    expect(() => factory.assertDurableWhatsAppActivation(ephemeral)).toThrow(/INCOMPATIBLE_WEB_APIS/);
    const installedChrome = descriptor('chromium-user-data-dir', 'chromium-direct', installed('chrome', '2.0.0'));
    expect(factory.describe(installedChrome).durableWhatsAppApproved).toBe(false);
    expect(() => factory.assertDurableWhatsAppActivation(installedChrome)).toThrow(/INCOMPATIBLE_WEB_APIS/);
    expect(factory.describe(descriptor('chromium-user-data-dir', 'chromium-direct')).durableWhatsAppApproved).toBe(true);
  });

  it('keeps the legacy namespace anchored to the current profile root', () => {
    expect(resolveBrowserProfileNamespace(root, builtin).root).toBe(path.resolve(root));
    expect(resolveBrowserProfileNamespace(root, legacy).root).toBe(path.resolve(root));
  });
});
