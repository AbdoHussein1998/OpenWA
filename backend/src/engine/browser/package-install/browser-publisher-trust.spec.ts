import * as assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserPackageSignatureVerifier, BrowserPublisherTrustStore } from './browser-package-signature.service';

function key() {
  const pair = generateKeyPairSync('ed25519');
  return { secret: pair.privateKey,
    public: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
}

describe('browser signing-key rotation and revocation', () => {
  it('supports old and new keys in one enrolled publisher', () => {
    const old = key(); const next = key(); const data = Buffer.from('exact signed manifest');
    const verifier = new BrowserPackageSignatureVerifier({ acme: { keys: [
      { id: '2025', spki: old.public, status: 'deprecated' },
      { id: '2026', spki: next.public, status: 'active' },
    ] } });
    verifier.verify('acme', data, sign(null, data, old.secret));
    verifier.verify('acme', data, sign(null, data, next.secret));
    assert.throws(() => verifier.verify('another', data, sign(null, data, next.secret)),
      (err: any) => err.code === 'PUBLISHER_UNTRUSTED');
  });
  it('revokes a specific enrolled signing key without disabling the replacement', () => {
    const old = key(); const next = key(); const data = Buffer.from('manifest');
    const verifier = new BrowserPackageSignatureVerifier({ acme: { keys: [
      { id: 'old', spki: old.public, status: 'revoked' },
      { id: 'new', spki: next.public, status: 'active' },
    ] } });
    assert.throws(() => verifier.verify('acme', data, sign(null, data, old.secret)),
      (err: any) => err.code === 'PUBLISHER_KEY_REVOKED');
    verifier.verify('acme', data, sign(null, data, next.secret));
  });
  it('rejects repeated public keys with different key IDs', () => {
    const old = key();
    assert.throws(() => new BrowserPackageSignatureVerifier({ acme: { keys: [
      { id: 'x', spki: old.public, status: 'revoked' },
      { id: 'y', spki: old.public, status: 'active' },
    ] } }), (err: any) => err.code === 'TRUST_STORE_INVALID');
  });
});


describe('persistent administrator publisher approval', () => {
  it('requires trust, takes effect without restart, and rejects revoked keys', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-trust-'));
    try {
      const k = key(), data = Buffer.from('exact manifest'), signature = sign(null, data, k.secret);
      const verifier = new BrowserPackageSignatureVerifier(undefined, root);
      const store = new BrowserPublisherTrustStore(root);
      const publisher = 'ui-test-publisher';
      assert.throws(() => verifier.verify(publisher, data, signature), (e: any) => e.code === 'PUBLISHER_UNTRUSTED');
      const registry = { [publisher]: { keys: [{ id: 'first', spki: k.public, status: 'active' as const }] } };
      await store.enroll(registry);
      verifier.verify(publisher, data, signature);
      new BrowserPackageSignatureVerifier(undefined, root).verify(publisher, data, signature);
      await assert.rejects(() => store.enroll(registry), (e: any) => e.code === 'PUBLISHER_ALREADY_ENROLLED');
      assert.throws(() => verifier.verify(publisher, Buffer.from('tampered'), signature), (e: any) => e.code === 'SIGNATURE_INVALID');
      await store.revoke(publisher);
      assert.throws(() => verifier.verify(publisher, data, signature), (e: any) => e.code === 'PUBLISHER_KEY_REVOKED');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('persistent publisher key lifecycle', () => {
  it('rotates independently, rejects last-key deprecation and never resurrects revoked keys', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-rotation-'));
    try {
      const publisher = 'rotation-test', old = key(), next = key(), data = Buffer.from('exact signed bytes');
      const store = new BrowserPublisherTrustStore(root);
      const verifier = new BrowserPackageSignatureVerifier(undefined, root);
      await store.enroll({ [publisher]: { keys: [{ id: 'old', spki: old.public, status: 'active' }] } });
      await assert.rejects(() => store.setKeyStatus(publisher, 'old', 'deprecated'), (e: any) => e.code === 'PUBLISHER_REPLACEMENT_KEY_REQUIRED');
      await store.addKey(publisher, { id: 'new', spki: next.public, status: 'active' });
      await assert.rejects(() => store.addKey(publisher, { id: 'duplicate', spki: next.public, status: 'active' }), (e: any) => e.code === 'PUBLISHER_KEY_ALREADY_ENROLLED');
      await store.setKeyStatus(publisher, 'old', 'deprecated');
      verifier.verify(publisher, data, sign(null, data, old.secret));
      verifier.verify(publisher, data, sign(null, data, next.secret));
      await store.setKeyStatus(publisher, 'old', 'revoked');
      assert.throws(() => verifier.verify(publisher, data, sign(null, data, old.secret)), (e: any) => e.code === 'PUBLISHER_KEY_REVOKED');
      verifier.verify(publisher, data, sign(null, data, next.secret));
      await assert.rejects(() => store.setKeyStatus(publisher, 'old', 'deprecated'), (e: any) => e.code === 'PUBLISHER_KEY_REVOKED');
      assert.match(store.list().find(p => p.publisherId === publisher)!.keys[0].fingerprintSha256, /^[a-f0-9]{64}$/);
      await store.revoke(publisher);
      await assert.rejects(() => store.addKey(publisher, { id: 'third', spki: key().public, status: 'active' }), (e: any) => e.code === 'PUBLISHER_NO_ACTIVE_KEY');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('keeps deployment-managed keys read-only', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-deploy-'));
    const previous = process.env.BROWSER_PLUGIN_PUBLISHER_KEYRING;
    try {
      process.env.BROWSER_PLUGIN_PUBLISHER_KEYRING = JSON.stringify({ 'deploy-test': key().public });
      const store = new BrowserPublisherTrustStore(root);
      assert.equal(store.list()[0].managed, false);
      await assert.rejects(() => store.addKey('deploy-test', { id: 'new', spki: key().public, status: 'active' }), (e: any) => e.code === 'PUBLISHER_NOT_UI_MANAGED');
      await assert.rejects(() => store.setKeyStatus('deploy-test', 'legacy', 'revoked'), (e: any) => e.code === 'PUBLISHER_NOT_UI_MANAGED');
    } finally {
      if (previous === undefined) delete process.env.BROWSER_PLUGIN_PUBLISHER_KEYRING;
      else process.env.BROWSER_PLUGIN_PUBLISHER_KEYRING = previous;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
