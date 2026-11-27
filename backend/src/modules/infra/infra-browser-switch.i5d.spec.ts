import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserV2SwitchJournalStore } from '../../engine/browser/compatibility/browser-v2-switch-journal';
import { InfraBrowserSwitchService } from './infra-browser-switch.service';

const BRAVE = { reference: { providerId: 'brave', version: 'built-in', origin: 'built-in' },
  runtimeKind: 'chromium-direct', profileKind: 'chromium-user-data-dir' } as const;
const TARGET = { reference: { providerId: 'obscura', version: '0.2.7', origin: 'installed-package',
  artifactSha256: 'a'.repeat(64) }, runtimeKind: 'managed-cdp', profileKind: 'isolated-volume',
  compatibilityReportSha256: 'b'.repeat(64) } as const;

describe('I5d cross-generation browser switching gate', () => {
  let original: string;
  let directory: string;
  beforeEach(async () => {
    original = process.cwd();
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'openwa-i5d-infra-'));
    process.chdir(directory);
    await fs.mkdir('data');
  });
  afterEach(async () => { process.chdir(original); await fs.rm(directory, { recursive: true, force: true }); });

  const instance = (): InfraBrowserSwitchService => Object.create(InfraBrowserSwitchService.prototype);

  it('rejects old V1 browser setting edits and legacy restarts when a V2 intent exists', async () => {
    const journal = new BrowserV2SwitchJournalStore();
    await journal.prepare({ previousProvider: BRAVE, targetProvider: TARGET }, async () => undefined);
    const switchService = instance();
    expect(() => switchService.assertConfigEditable({ engine: { browserType: 'brave' } }))
      .toThrow(/Versioned V2 browser switch journal exists/);
    expect(() => switchService.assertLegacyRestartAllowed())
      .toThrow(/Versioned V2 browser switch journal exists/);
  });

  it('fails closed when the V2 journal is corrupt, not treating corruption as idle', async () => {
    await fs.writeFile(path.join(directory, 'data', '.browser-v2-switch.json'), '{ broken');
    expect(() => instance().assertConfigEditable({ engine: { browserType: 'chromium' } }))
      .toThrow(/manual recovery required/);
  });

  it('leaves unrelated infrastructure config edits alone', async () => {
    const journal = new BrowserV2SwitchJournalStore();
    await journal.prepare({ previousProvider: BRAVE, targetProvider: TARGET }, async () => undefined);
    expect(() => instance().assertConfigEditable({ engine: {} })).not.toThrow();
  });
});
