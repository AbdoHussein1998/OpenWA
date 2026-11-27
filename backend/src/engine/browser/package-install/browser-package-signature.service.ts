import { createPublicKey, createHash, verify, randomUUID, type KeyObject } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BrowserPackagePaths } from '../package-store/browser-package-paths';
import { FilesystemBrowserPackageLock } from '../package-store/browser-package-lock';
import { BrowserPackageInstallError } from './browser-package-v2.schema';

/** Enrollment is controlled by deployment configuration, explicit approval, or verified first-use admin uploads. */
type KeyStatus = 'active' | 'deprecated' | 'revoked';
export interface PublisherKey { readonly id: string; readonly spki: string; readonly status: KeyStatus; }
export type PublisherTrustEntry = string | { readonly keys: readonly PublisherKey[] };
export type PublisherTrustRegistry = Readonly<Record<string, PublisherTrustEntry>>;

type VerifiedKey = { readonly id: string; readonly key: KeyObject; readonly status: KeyStatus };

function invalid(): never { throw new BrowserPackageInstallError('TRUST_STORE_INVALID'); }
function parseKey(input: string): KeyObject {
  if (typeof input !== 'string' || !/^[A-Za-z0-9+/=]{32,400}$/.test(input)) invalid();
  try {
    const key = createPublicKey({ key: Buffer.from(input, 'base64'), type: 'spki', format: 'der' });
    if (key.asymmetricKeyType !== 'ed25519') invalid();
    return key;
  } catch { return invalid(); }
}

/** Untrusted enrollment proposal; possession of a signing key is not publisher trust. */
export function parseEmbeddedPublisher(bytes: Buffer, publisherId: string): PublisherKey {
  try {
    const raw: unknown = JSON.parse(bytes.toString('utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid();
    const value = raw as Record<string, unknown>;
    if (Object.keys(value).length !== 4 || value.publisherId !== publisherId ||
        value.algorithm !== 'ed25519' || typeof value.keyId !== 'string' || typeof value.publicKey !== 'string') invalid();
    const key: PublisherKey = { id: value.keyId, spki: value.publicKey, status: 'active' };
    new BrowserPackageSignatureVerifier({ [publisherId]: { keys: [key] } });
    if (parseKey(key.spki).export({ type: 'spki', format: 'der' }).toString('base64') !== key.spki) invalid();
    return key;
  } catch { throw new BrowserPackageInstallError('PUBLISHER_EMBEDDED_INVALID'); }
}
export function publisherFingerprint(spki: string): string {
  return createHash('sha256').update(parseKey(spki).export({ type: 'spki', format: 'der' })).digest('hex');
}

/**
 * One publisher may rotate signing keys without changing the publisher ID.
 * Deprecated keys remain acceptable for signatures until explicitly revoked.
 * Deprecation is advisory; it does not distinguish old from newly signed releases. Revocation affects every fresh preflight/launch check.
 * The signer uses only registered keys. First-use admin upload policy lives in the installation coordinator.
 */
export class BrowserPackageSignatureVerifier {
  private readonly trusted = new Map<string, readonly VerifiedKey[]>();
  private readonly dynamic: boolean;
  constructor(registry?: PublisherTrustRegistry, private readonly root?: string) {
    this.dynamic = registry === undefined && root !== undefined;
    let entries: PublisherTrustRegistry;
    if (registry !== undefined) entries = registry;
    else {
      entries = root ? new BrowserPublisherTrustStore(root).combined() : deploymentTrust();
    }
    if (!entries || typeof entries !== 'object' || Array.isArray(entries) ||
        Object.keys(entries).length > 128) invalid();
    for (const [publisherId, config] of Object.entries(entries)) {
      if (!/^[a-z][a-z0-9-]{2,63}$/.test(publisherId)) invalid();
      const keys = typeof config === 'string'
        ? [{ id: 'legacy', spki: config, status: 'active' as const }]
        : config && typeof config === 'object' && !Array.isArray(config) &&
          Object.keys(config).length === 1 && Array.isArray(config.keys) ? config.keys : invalid();
      if (!keys.length || keys.length > 16) invalid();
      const seen = new Set<string>();
      const seenPublicKeys = new Set<string>();
      const verified: VerifiedKey[] = [];
      for (const entry of keys) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
            Object.keys(entry).some(name => !['id', 'spki', 'status'].includes(name)) ||
            Object.keys(entry).length !== 3 || typeof entry.id !== 'string' ||
            !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(entry.id) ||
            !['active', 'deprecated', 'revoked'].includes(entry.status)) invalid();
        const key = parseKey(entry.spki);
        const fingerprint = key.export({ type: 'spki', format: 'der' }).toString('base64');
        if (seen.has(entry.id) || seenPublicKeys.has(fingerprint)) invalid();
        seen.add(entry.id); seenPublicKeys.add(fingerprint);
        verified.push({ id: entry.id, key, status: entry.status });
      }
      this.trusted.set(publisherId, Object.freeze(verified));
    }
  }
  verify(publisherId: string, exactManifestBytes: Buffer, signature: Buffer): void {
    this.verifySigner(publisherId, exactManifestBytes, signature);
  }
  verifySigner(publisherId: string, exactManifestBytes: Buffer, signature: Buffer): { id: string; fingerprintSha256: string } {
    if (this.dynamic) return new BrowserPackageSignatureVerifier(new BrowserPublisherTrustStore(this.root!).combined()).verifySigner(publisherId, exactManifestBytes, signature);
    if (signature.length !== 64) throw new BrowserPackageInstallError('SIGNATURE_INVALID');
    const keys = this.trusted.get(publisherId);
    if (!keys?.length) throw new BrowserPackageInstallError('PUBLISHER_UNTRUSTED');
    for (const entry of keys) {
      if (!verify(null, exactManifestBytes, entry.key, signature)) continue;
      if (entry.status === 'revoked') throw new BrowserPackageInstallError('PUBLISHER_KEY_REVOKED');
      return { id: entry.id, fingerprintSha256: createHash('sha256').update(entry.key.export({ type: 'spki', format: 'der' })).digest('hex') };
    }
    throw new BrowserPackageInstallError('SIGNATURE_INVALID');
  }
}


function deploymentTrust(): PublisherTrustRegistry {
  try {
    const value = JSON.parse(process.env.BROWSER_PLUGIN_PUBLISHER_KEYRING ??
      process.env.BROWSER_PLUGIN_TRUSTED_PUBLISHERS ?? '{}') as PublisherTrustRegistry;
    new BrowserPackageSignatureVerifier(value);
    return value;
  } catch { return invalid(); }
}

/** Host-owned public keys, pinned by an unscoped administrator or deployment configuration.
 * Archive keys are enrollment proposals; admin file intake may pin them after signature and payload validation. Deployment keys take precedence;
 * UI cannot overwrite or revoke deployment-managed identities. */
export class BrowserPublisherTrustStore {
  private readonly paths: BrowserPackagePaths;
  private readonly location: string;
  constructor(root: string) {
    this.paths = new BrowserPackagePaths(root);
    this.location = path.join(this.paths.root, 'publisher-trust.json');
  }
  private assertRoot(): void {
    this.paths.assertNoSymlink(this.paths.root);
    if (!fs.existsSync(this.paths.root)) return;
    const stat = fs.lstatSync(this.paths.root);
    if (!stat.isDirectory() || (process.platform !== 'win32' &&
        ((stat.mode & 0o022) !== 0 || stat.uid !== process.getuid?.()))) invalid();
  }
  private read(): PublisherTrustRegistry {
    this.assertRoot();
    this.paths.assertNoSymlink(this.location);
    let fd: number;
    try {
      const before = fs.lstatSync(this.location);
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) invalid();
      fd = fs.openSync(this.location, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw e; }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.size > 256 * 1024 ||
          (process.platform !== 'win32' && ((st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()))) invalid();
      const bytes = Buffer.alloc(256 * 1024 + 1);
      const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
      if (size !== st.size || size > 256 * 1024) invalid();
      const registry = JSON.parse(bytes.subarray(0, size).toString('utf8')) as PublisherTrustRegistry;
      new BrowserPackageSignatureVerifier(registry);
      return registry;
    } catch { return invalid(); } finally { fs.closeSync(fd); }
  }
  combined(): PublisherTrustRegistry {
    const registry = { ...this.read(), ...deploymentTrust() };
    new BrowserPackageSignatureVerifier(registry);
    return registry;
  }
  list() {
    const local = this.read(), deployment = deploymentTrust();
    return Object.entries(this.combined()).map(([publisherId, value]) => ({
      publisherId, managed: !Object.prototype.hasOwnProperty.call(deployment, publisherId) && Object.prototype.hasOwnProperty.call(local, publisherId),
      keys: (typeof value === 'string' ? [{ id: 'legacy', spki: value, status: 'active' as const }] : value.keys)
        .map(key => ({ ...key, fingerprintSha256: createHash('sha256').update(parseKey(key.spki).export({ type: 'spki', format: 'der' })).digest('hex') })),
    }));
  }
  private async update(change: (registry: PublisherTrustRegistry) => PublisherTrustRegistry): Promise<void> {
    await new FilesystemBrowserPackageLock(this.paths).runExclusive('publisher-trust', async () => {
      const next = change(this.read());
      new BrowserPackageSignatureVerifier(next);
      new BrowserPackageSignatureVerifier({ ...next, ...deploymentTrust() });
      const serialized = JSON.stringify(next);
      if (Buffer.byteLength(serialized) > 256 * 1024) invalid();
      this.paths.ensurePrivateDirectory(this.paths.root);
      this.assertRoot();
      const temporary = path.join(this.paths.root, `.publisher-trust-${randomUUID()}.tmp`);
      try {
        const fd = fs.openSync(temporary, 'wx', 0o600);
        try { fs.writeFileSync(fd, serialized); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        this.paths.assertNoSymlink(this.location);
        fs.renameSync(temporary, this.location);
        if (process.platform !== 'win32') {
          const dir = fs.openSync(this.paths.root, 'r');
          try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
        }
      } finally { try { fs.unlinkSync(temporary); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; } }
    });
  }
  async enroll(registry: PublisherTrustRegistry, embedded = false): Promise<void> {
    new BrowserPackageSignatureVerifier(registry);
    const entries = Object.entries(registry);
    if (entries.length !== 1) invalid();
    const [id, value] = entries[0];
    if (typeof value === 'string' || value.keys.length !== 1 || value.keys[0].status !== 'active') invalid();
    await this.update(current => {
      if (Object.prototype.hasOwnProperty.call(current, id) || Object.prototype.hasOwnProperty.call(deploymentTrust(), id))
        throw new BrowserPackageInstallError('PUBLISHER_ALREADY_ENROLLED');
      if (embedded) {
        const fingerprint = publisherFingerprint(value.keys[0].spki);
        for (const existing of Object.values({ ...current, ...deploymentTrust() })) {
          const keys = typeof existing === 'string' ? [{ spki: existing }] : existing.keys;
          if (keys.some(key => publisherFingerprint(key.spki) === fingerprint))
            throw new BrowserPackageInstallError('PUBLISHER_EMBEDDED_KEY_ALREADY_KNOWN');
        }
      }
      return { ...current, [id]: value };
    });
  }
  private managedKeys(current: PublisherTrustRegistry, id: string): readonly PublisherKey[] {
    if (Object.prototype.hasOwnProperty.call(deploymentTrust(), id) || !Object.prototype.hasOwnProperty.call(current, id))
      throw new BrowserPackageInstallError('PUBLISHER_NOT_UI_MANAGED');
    const value = current[id];
    return typeof value === 'string' ? [{ id: 'legacy', spki: value, status: 'active' }] : value.keys;
  }
  /** Rotation is explicit and append-only; a revoked publisher cannot be resurrected. */
  async addKey(id: string, key: PublisherKey): Promise<void> {
    new BrowserPackageSignatureVerifier({ [id]: { keys: [key] } });
    if (key.status !== 'active') invalid();
    await this.update(current => {
      const keys = this.managedKeys(current, id);
      if (!keys.some(k => k.status === 'active')) throw new BrowserPackageInstallError('PUBLISHER_NO_ACTIVE_KEY');
      if (keys.some(k => k.id === key.id || k.spki === key.spki))
        throw new BrowserPackageInstallError('PUBLISHER_KEY_ALREADY_ENROLLED');
      return { ...current, [id]: { keys: [...keys, key] } };
    });
  }
  async setKeyStatus(id: string, keyId: string, status: 'deprecated' | 'revoked'): Promise<void> {
    if (status !== 'deprecated' && status !== 'revoked') invalid();
    await this.update(current => {
      const keys = this.managedKeys(current, id);
      const key = keys.find(k => k.id === keyId);
      if (!key) throw new BrowserPackageInstallError('PUBLISHER_KEY_NOT_FOUND');
      if (key.status === 'revoked' && status !== 'revoked') throw new BrowserPackageInstallError('PUBLISHER_KEY_REVOKED');
      if (status === 'deprecated' && key.status === 'active' && !keys.some(k => k.id !== keyId && k.status === 'active'))
        throw new BrowserPackageInstallError('PUBLISHER_REPLACEMENT_KEY_REQUIRED');
      return { ...current, [id]: { keys: keys.map(k => k.id === keyId ? { ...k, status } : k) } };
    });
  }
  async revoke(id: string): Promise<void> {
    await this.update(current => {
      if (Object.prototype.hasOwnProperty.call(deploymentTrust(), id) || !Object.prototype.hasOwnProperty.call(current, id))
        throw new BrowserPackageInstallError('PUBLISHER_NOT_UI_MANAGED');
      const value = current[id];
      const keys = typeof value === 'string' ? [{ id: 'legacy', spki: value, status: 'revoked' as const }] : value.keys.map(key => ({ ...key, status: 'revoked' as const }));
      return { ...current, [id]: { keys } };
    });
  }
}
