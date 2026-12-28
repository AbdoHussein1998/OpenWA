import { readOnlyEvidenceMount, validEvidence } from './runtime-evidence';
describe('exit evidence', () => {
  it('requires a unique read-only mount', () => {
    const mount = '12 1 0:1 / /run/openwa-exits ro,nosuid - ext4 disk rw';
    expect(readOnlyEvidenceMount(mount)).toBe(true);
    for (const value of ['', mount.replace('ro,', 'rw,'), mount + '\n' + mount, mount.replace('exits', 'exits-copy')])
      expect(readOnlyEvidenceMount(value)).toBe(false);
  });
  it('rejects stale, mismatched or impossible exit evidence', () => {
    const e = {
      incarnation: 'fixture',
      container: 'a'.repeat(64),
      daemon: 'fixture',
      started: 1,
      finished: 10,
      observed: 20,
    };
    expect(validEvidence(e, 'fixture', 25)).toBe(true);
    expect(validEvidence(e, 'fixture', 86400021)).toBe(false);
    for (const delta of [
      { finished: 0 },
      { finished: 21 },
      { observed: 26 },
      { daemon: '' },
      { incarnation: 'other' },
      { container: 'short' },
    ])
      expect(validEvidence({ ...e, ...delta }, 'fixture', 25)).toBe(false);
  });
});
