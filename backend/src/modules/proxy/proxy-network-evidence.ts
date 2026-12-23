import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { constants, openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isIP } from 'node:net';
import type { ProxyNetworkConfig } from '../../engine/network/effective-network-config';
import { publicAddress } from './proxy-configuration.policy';

const MAX_BYTES = 128 * 1024;
const MAX_VALIDITY_MS = 24 * 60 * 60 * 1000;
export const VERIFIER = 'alhakim-network-v3';
const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const invalid = () => new Error('PROXY_NETWORK_EVIDENCE_INVALID');
function base64(value: unknown): Buffer {
  if (typeof value !== 'string' || !value || value.length > MAX_BYTES || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw invalid();
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) throw invalid();
  return bytes;
}
export interface NetworkEvidenceSettings {
  readonly file: string;
  readonly publicKey: KeyObject;
  readonly fileSha256: string;
  readonly deploymentSha256: string;
  readonly observerSha256: string;
}
/** A deployment-owned trust root, not package metadata or an HTTP input. */
export function parseNetworkEvidenceSettings(env: Record<string, unknown>): NetworkEvidenceSettings {
  try {
    const file = env.PROXY_NETWORK_EVIDENCE_FILE;
    const fileSha256 = env.PROXY_NETWORK_EVIDENCE_SHA256;
    const deploymentSha256 = env.PROXY_NETWORK_DEPLOYMENT_SHA256;
    const observerSha256 = env.PROXY_NETWORK_OBSERVER_SHA256;
    if (typeof file !== 'string' || !isAbsolute(file) || file.includes('\0') ||
        !digest(fileSha256) || !digest(deploymentSha256) || !digest(observerSha256)) throw invalid();
    const publicKey = createPublicKey({ key: base64(env.PROXY_NETWORK_EVIDENCE_PUBLIC_KEY), format: 'der', type: 'spki' });
    if (publicKey.asymmetricKeyType !== 'ed25519') throw invalid();
    return { file, publicKey, fileSha256, deploymentSha256, observerSha256 };
  } catch { throw invalid(); }
}
export interface EvidenceRuntime {
  readonly engine: string;
  readonly runtimeKind: string | null;
  readonly key: string;
}
// Cache only the last immutable file fingerprint. Re-open and compare inode,
// timestamps and size on each check, including atomic file replacement.
let lastBrowser: { fingerprint: string; digest: string } | undefined;

// Browser evidence requires an explicitly selected, immutable native executable.
// Wrappers and fallback discovery are ambiguous and cannot be certified here.
function browserIdentity(runtime: EvidenceRuntime, deployment: string): string | undefined {
  if (runtime.engine !== 'whatsapp-web.js' || runtime.runtimeKind !== 'chromium-direct') return;
  const key = JSON.parse(runtime.key);
  if (!Array.isArray(key) || key.length !== 10) return;
  const [origin,provider,version,,,settings,,platform,arch,launch] = key;
  if (origin !== 'built-in' || !['brave','chromium'].includes(provider) || !version ||
      settings?.type !== provider || settings.strictExecutablePath !== true ||
      platform !== process.platform || arch !== process.arch || !isAbsolute(settings.executablePath) ||
      typeof launch?.headless !== 'boolean' || !Array.isArray(launch.args) ||
      !launch.args.every((arg: unknown) => typeof arg === 'string')) return;
  const fd = openSync(settings.executablePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !(stat.mode & 0o111) || (stat.mode & 0o022) || stat.size > 1024 ** 3) return;
    const fingerprint = String([stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs]);
    const identity = (executable: string) => sha256(JSON.stringify([VERIFIER, 'native-browser',
      deployment, runtime.engine, runtime.runtimeKind, runtime.key, executable, process.version]));
    if (lastBrowser?.fingerprint === fingerprint) return identity(lastBrowser.digest);
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    let offset = 0;
    while (offset < stat.size) {
      const n = readSync(fd,buffer,0,Math.min(stat.size-offset,buffer.length),offset);
      if (!n || (!offset && (n < 4 || buffer.readUInt32BE() !== 0x7f454c46))) return;
      hash.update(buffer.subarray(0,n));
      offset += n;
    }
    if (!offset || fstatSync(fd).ctimeMs !== stat.ctimeMs) return;
    lastBrowser = {fingerprint,digest:hash.digest('hex')};
    return identity(lastBrowser.digest);
  } finally { closeSync(fd); }
}

/** Built-in Linux runtime identities for isolated acceptance only.
 * The externally measured deployment digest must bind the immutable image, dependencies and
 * egress policy. This process cannot independently attest those host controls. */
export function evidenceRuntimeIdentity(runtime: EvidenceRuntime, deploymentSha256: string): string | undefined {
  if (process.platform !== 'linux' ||
      !['x64', 'arm64'].includes(process.arch) || !digest(deploymentSha256) || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') return;
  try {
    if (runtime.engine !== 'baileys') return browserIdentity(runtime, deploymentSha256);
    if (runtime.runtimeKind !== null) return;
    const library: unknown = JSON.parse(runtime.key);
    if (!exact(library, ['name','version']) || library.name !== '@whiskeysockets/baileys' ||
        typeof library.version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(library.version)) return;
    // The deployment pin binds the image, including proxy libraries and host policy.
    return sha256(JSON.stringify([VERIFIER, 'baileys-node-agent-and-fetch-dispatcher', deploymentSha256,
      runtime.engine, library.name, library.version, process.platform, process.arch, process.version,
      process.versions.openssl, process.versions.undici ?? '',
      process.env.BAILEYS_WA_VERSION ?? '', process.env.BAILEYS_SYNC_FULL_HISTORY ?? '',
      process.env.BAILEYS_BROWSER_NAME ?? '', process.env.BAILEYS_MARK_ONLINE_ON_CONNECT ?? '',
      process.env.MEDIA_DOWNLOAD_ENABLED ?? '', process.env.NODE_USE_ENV_PROXY ?? '', process.env.NODE_OPTIONS ?? '']));
  } catch { return; }
}
/** Exact literal public IPv4 endpoint only; DNS and private networks need separate runtime
 * enforcement. No credential values (or password-derived hashes) enter evidence. */
export function evidenceRouteIdentity(network: ProxyNetworkConfig): string | undefined {
  if (isIP(network.host) !== 4 || !publicAddress(network.host) ||
      !['http','https'].includes(network.protocol) ||
      !Number.isSafeInteger(network.port) || network.port < 1 || network.port > 65535) return;
  return sha256(JSON.stringify([network.protocol, network.host, network.port,
    network.authentication ? 'username-password' : 'none']));
}
interface EvidenceEntry {
  readonly routeSha256: string;
  readonly checkedAtMs: number;
  readonly expiresAtMs: number;
  readonly observationsSha256: string;
}
export interface NetworkEvidenceSnapshot {
  readonly fileSha256: string;
  readonly runtimeSha256: string;
  readonly entries: ReadonlyMap<string, EvidenceEntry>;
}
const checks = ['websocket', 'mediaUpload', 'mediaDownload', 'mediaRetry', 'auxiliaryRequests',
  'proxyUnavailable', 'authenticationFailure', 'directEgressBlocked', 'directControl', 'reconnect', 'restart', 'reassignment', 'webRtcPolicy'] as const;
const observationKeys = ['proxyConnections', 'proxiedOriginRequests', 'directOriginRequests',
  'unexpectedDnsRequests', 'unexpectedIpv6Requests', 'unexpectedUdpRequests', 'droppedPackets'] as const;

function validObservations(value: unknown): boolean {
  if (!exact(value, observationKeys)) return false;
  const { proxyConnections, proxiedOriginRequests, directOriginRequests,
    unexpectedDnsRequests, unexpectedIpv6Requests } = value;
  return typeof proxyConnections === 'number' && Number.isSafeInteger(proxyConnections) && proxyConnections > 0 &&
    typeof proxiedOriginRequests === 'number' && Number.isSafeInteger(proxiedOriginRequests) && proxiedOriginRequests > 0 &&
    directOriginRequests === 0 && unexpectedDnsRequests === 0 && unexpectedIpv6Requests === 0 &&
    value.unexpectedUdpRequests === 0 && value.droppedPackets === 0;
}
/** Authenticate the exact signed payload bytes before parsing them. Do not accept a
 * declared capability, a generic proxy probe, or an unsigned successful result. */
export function verifyNetworkEvidence(bytes: Buffer, settings: NetworkEvidenceSettings, runtimeSha256: string): NetworkEvidenceSnapshot {
  try {
    if (!bytes.length || bytes.length > MAX_BYTES || sha256(bytes) !== settings.fileSha256 || !digest(runtimeSha256)) throw invalid();
    const envelope: unknown = JSON.parse(bytes.toString('utf8'));
    if (!exact(envelope, ['payload','signature'])) throw invalid();
    const payload = base64(envelope.payload);
    const signature = base64(envelope.signature);
    if (signature.length !== 64 || !verify(null, payload, settings.publicKey, signature)) throw invalid();
    const report: unknown = JSON.parse(payload.toString('utf8'));
    if (!exact(report, ['schemaVersion','verifierVersion','deploymentSha256','runtimeSha256','observerSha256','entries']) ||
        report.schemaVersion !== 3 || report.verifierVersion !== VERIFIER || report.observerSha256 !== settings.observerSha256 ||
        report.deploymentSha256 !== settings.deploymentSha256 || report.runtimeSha256 !== runtimeSha256 ||
        !Array.isArray(report.entries) || report.entries.length < 1 || report.entries.length > 256) throw invalid();
    const entries = new Map<string, EvidenceEntry>();
    for (const entry of report.entries) {
      if (!exact(entry,['routeSha256','checkedAtMs','expiresAtMs','checks','observations','observationsSha256']) ||
          !digest(entry.routeSha256) || !digest(entry.observationsSha256) || !validObservations(entry.observations) ||
          entry.observationsSha256 !== sha256(JSON.stringify(entry.observations)) ||
          typeof entry.checkedAtMs !== 'number' || !Number.isSafeInteger(entry.checkedAtMs) || entry.checkedAtMs < 0 ||
          typeof entry.expiresAtMs !== 'number' || !Number.isSafeInteger(entry.expiresAtMs) ||
          entry.expiresAtMs <= entry.checkedAtMs || entry.expiresAtMs - entry.checkedAtMs > MAX_VALIDITY_MS ||
          !exact(entry.checks, checks) || !checks.every(key => (entry.checks as Record<string,unknown>)[key] === true) || entries.has(entry.routeSha256)) throw invalid();
      entries.set(entry.routeSha256, Object.freeze({
        routeSha256: entry.routeSha256, checkedAtMs: entry.checkedAtMs, expiresAtMs: entry.expiresAtMs,
        observationsSha256: entry.observationsSha256,
      }));
    }
    return {fileSha256:settings.fileSha256,runtimeSha256,entries};
  } catch { throw invalid(); }
}
/** Bounded local read. The operator must mount the file and its parent directory read-only.
 * O_NOFOLLOW rejects a final-component symlink, and O_NONBLOCK avoids FIFO waits. */
export function readNetworkEvidence(settings: NetworkEvidenceSettings, runtimeSha256: string): NetworkEvidenceSnapshot {
  let fd: number | undefined;
  try {
    fd = openSync(settings.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_BYTES || (stat.mode & 0o022) !== 0) throw invalid();
    const data = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const count = readSync(fd,data,offset,data.length-offset,null);
      if (!count) break;
      offset += count;
    }
    if (offset !== stat.size) throw invalid();
    return verifyNetworkEvidence(data.subarray(0,offset),settings,runtimeSha256);
  } catch { throw invalid(); }
  finally { if (fd !== undefined) closeSync(fd); }
}
export function currentEvidence(snapshot: NetworkEvidenceSnapshot, routeSha256: string | undefined, nowMs: number): EvidenceEntry | undefined {
  const entry = routeSha256 ? snapshot.entries.get(routeSha256) : undefined;
  return entry && Number.isFinite(nowMs) && entry.checkedAtMs <= nowMs && nowMs < entry.expiresAtMs ? entry : undefined;
}
