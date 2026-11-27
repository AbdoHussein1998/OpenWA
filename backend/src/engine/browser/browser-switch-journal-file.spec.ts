import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { assertSafeBrowserSwitchJournalPath, MAX_BROWSER_SWITCH_JOURNAL_BYTES,
  readSafeBrowserSwitchJournalJson } from './browser-switch-journal-file';

describe('P8 recovery journal filesystem safety', () => {
  let root: string;
  let journal: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-p8-journal-'));
    journal = path.join(root, 'data', '.browser-switch.json');
    fs.mkdirSync(path.dirname(journal));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('treats only an absent regular file as an empty journal', () => {
    expect(readSafeBrowserSwitchJournalJson(journal)).toBeNull();
    fs.writeFileSync(journal, JSON.stringify({ operationId: 'a' }));
    expect(readSafeBrowserSwitchJournalJson(journal)).toEqual({ operationId: 'a' });
  });

  it('rejects a symlinked journal file', () => {
    const external = path.join(root, 'external.json');
    fs.writeFileSync(external, JSON.stringify({ operationId: 'external' }));
    fs.symlinkSync(external, journal);
    expect(() => readSafeBrowserSwitchJournalJson(journal)).toThrow(/Unsafe browser switch journal path/);
  });

  it('rejects a symlinked parent directory, even if journal itself is a regular file', () => {
    fs.rmSync(path.dirname(journal), { recursive: true });
    const externalDir = path.join(root, 'external');
    fs.mkdirSync(externalDir);
    fs.writeFileSync(path.join(externalDir, '.browser-switch.json'), '{}');
    fs.symlinkSync(externalDir, path.dirname(journal), 'dir');
    expect(() => readSafeBrowserSwitchJournalJson(journal)).toThrow(/Unsafe browser switch journal path/);
    expect(() => assertSafeBrowserSwitchJournalPath(journal)).toThrow(/Unsafe browser switch journal path/);
  });

  it('rejects special files and directories before opening their content', () => {
    fs.mkdirSync(journal);
    expect(() => readSafeBrowserSwitchJournalJson(journal)).toThrow(/Unsafe browser switch journal path/);
  });

  it('rejects oversized and truncated files rather than parsing or silently ignoring them', () => {
    fs.writeFileSync(journal, 'x'.repeat(MAX_BROWSER_SWITCH_JOURNAL_BYTES + 1));
    expect(() => readSafeBrowserSwitchJournalJson(journal)).toThrow(/size\/type/);
    fs.writeFileSync(journal, '{');
    expect(() => readSafeBrowserSwitchJournalJson(journal)).toThrow(/size\/type/);
    fs.writeFileSync(journal, '{invalid}');
    expect(() => readSafeBrowserSwitchJournalJson(journal)).toThrow();
  });
});
