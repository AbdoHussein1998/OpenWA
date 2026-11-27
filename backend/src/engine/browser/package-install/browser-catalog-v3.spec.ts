import * as assert from 'node:assert/strict';
import { BrowserArtifactFetcher } from './browser-artifact-fetch.service';

const pinned = {
  providerId: 'sample-browser', version: '1.2.3', artifactSha256: 'a'.repeat(64),
  runtimeKind: 'managed-cdp' as const, profileKind: 'isolated-volume' as const,
};

describe('approved V3 remote catalog', () => {
  it('preserves legacy catalog default and records explicit V3 intent', () => {
    const catalog = new BrowserArtifactFetcher([
      { id: 'legacy', url: 'https://download.example.org/a.zip', package: pinned },
      { id: 'streamed', url: 'https://download.example.org/b.zip', package: pinned, schemaVersion: 3 },
    ]);
    assert.equal(catalog.get('legacy').schemaVersion, undefined);
    assert.equal(catalog.get('streamed').schemaVersion, 3);
    assert.equal('fetch' in catalog, false, 'buffered catalog downloader has been retired');
  });
  it('rejects unsafe SSRF destinations before attempting a network request', () => {
    for (const unsafe of ['http://download.example.org/b.zip', 'https://127.0.0.1/b.zip',
      'https://localhost/b.zip', 'https://download.example.org:444/b.zip',
      'https://user:pass@download.example.org/b.zip']) {
      assert.throws(() => new BrowserArtifactFetcher([
        { id: 'unsafe', url: unsafe, package: pinned, schemaVersion: 3 },
      ]));
    }
  });
  it('cannot stream an unapproved or legacy release as a V3 artifact', async () => {
    const catalog = new BrowserArtifactFetcher([
      { id: 'legacy', url: 'https://download.example.org/b.zip', package: pinned },
    ]);
    await assert.rejects(catalog.fetchToFile('legacy', pinned.artifactSha256, '/tmp/must-not-create.zip'),
      (err: any) => err.code === 'CATALOG_RELEASE_CHANGED');
  });
});
