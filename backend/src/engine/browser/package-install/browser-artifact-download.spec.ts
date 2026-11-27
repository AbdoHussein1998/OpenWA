import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { Readable, PassThrough } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { BrowserArtifactFetcher, type BrowserApprovedCatalogRelease } from './browser-artifact-fetch.service';
import { BrowserDownloadPolicy, isPublicDownloadIpv4 } from './browser-download-policy';
import type { BrowserArtifactDownloadRequest } from './browser-artifact-download.types';

const origin = 'https://download.example.org';
const cdn = 'https://cdn.example.org';
const bytes = Buffer.from('a pinned artifact fixture, not an actual browser');
const sha = createHash('sha256').update(bytes).digest('hex');
const catalog: BrowserApprovedCatalogRelease[] = [{ id: 'fixture', url: origin + '/archive.zip', schemaVersion: 3,
  package: { providerId: 'sample-browser', version: '1.0.0', artifactSha256: sha, runtimeKind: 'managed-cdp', profileKind: 'isolated-volume' } }];
function reply(chunks: Buffer[], statusCode = 200, headers: Record<string, string> = {}): IncomingMessage {
  return Object.assign(Readable.from(chunks), { statusCode, headers }) as unknown as IncomingMessage;
}
function code(expected: string): (error: unknown) => boolean { return error => (error as {code?: string}).code === expected; }
function err(value: string): Error { return Object.assign(new Error('fixture'), { code: value }); }
class FixtureFetcher extends BrowserArtifactFetcher {
  protected readonly limits = { totalMs: 500, connectMs: 100, idleMs: 100, attempts: 3, retryDelayMs: 1, redirects: 3 };
  calls: { url: string; pinned: string }[] = [];
  lookups: string[] = [];
  answers: Record<string, {address: string; family: number}[]> = {};
  resolver?: () => Promise<readonly {address: string; family: number}[]>;
  responses: (() => IncomingMessage | Promise<IncomingMessage>)[] = [];
  constructor(origins: string[] = [origin, cdn]) { super(catalog, origins); }
  protected async resolveDns(host: string) {
    this.lookups.push(host);
    return this.resolver ? this.resolver() : this.answers[host] ?? [{ address: '8.8.8.8', family: 4 }];
  }
  protected async openResponse(url: URL, pinned: string, _signal: AbortSignal) {
    this.calls.push({ url: url.href, pinned });
    const next = this.responses.shift();
    if (!next) throw new Error('unexpected request');
    return next();
  }
}
async function fixture(run: (fetcher: FixtureFetcher, request: BrowserArtifactDownloadRequest) => Promise<void>, origins?: string[]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact-download-'));
  try { await run(new FixtureFetcher(origins), { url: origin + '/archive.zip', expectedSize: bytes.length, expectedSha256: sha, targetFile: path.join(dir, 'engine.zip') }); }
  finally { await fs.rm(dir, { recursive: true, force: true }); }
}
async function absent(file: string) { await assert.rejects(fs.stat(file), code('ENOENT')); }

describe('generic browser artifact downloader', () => {
  it('requires exact approved HTTPS origins and rejects invalid policy', () => {
    const policy = new BrowserDownloadPolicy([origin]);
    assert.equal(policy.authorize(origin + '/a.zip').origin, origin);
    for (const url of ['http://download.example.org/a', 'https://user@download.example.org/a', 'https://127.0.0.1/a',
      'https://[::1]/a', 'https://download.example.org:444/a', 'https://download.example.org/a#x', 'https://download.example.org\\a',
      'https://download.example.org.evil.org/a', 'https://localhost.local/a', 'https://x.home.arpa/a']) assert.throws(() => policy.authorize(url));
    for (const invalid of [[origin + '/a'], ['https://*.example.org'], [origin + '?x=1']]) assert.throws(() => new BrowserDownloadPolicy(invalid), code('DOWNLOAD_POLICY_INVALID'));
  });
  it('rejects non-public and special-use IPv4 addresses and all IPv6', () => {
    for (const ip of ['0.0.0.1','10.0.0.1','127.1.2.3','100.64.0.1','169.254.169.254','168.63.129.16','172.16.1.1','192.168.1.1','192.0.0.9','192.0.2.1','192.88.99.1','198.18.0.1','198.51.100.1','203.0.113.1','224.0.0.1','255.255.255.255','::1','::ffff:8.8.8.8']) assert.equal(isPublicDownloadIpv4(ip), false, ip);
    assert.equal(isPublicDownloadIpv4('8.8.8.8'), true);
  });
  it('streams exact bytes, verifies digest, pins DNS and reports progress', () => fixture(async (f, r) => {
    f.responses.push(() => reply([bytes.subarray(0, 8), bytes.subarray(8)], 200, {'content-length': String(bytes.length)}));
    const progress: number[] = [];
    await f.downloadToFile({...r, onProgress: p => { assert.equal(p.totalBytes, bytes.length); assert.equal(p.attempt, 1); progress.push(p.bytesReceived); }});
    assert.deepEqual(await fs.readFile(r.targetFile), bytes);
    assert.equal((await fs.stat(r.targetFile)).mode & 0o777, 0o600);
    assert.equal(progress[0], 0); assert.equal(progress.at(-1), bytes.length);
    assert.deepEqual(f.calls, [{url: r.url, pinned: '8.8.8.8'}]);
  }));
  it('fails closed without an approved origin before DNS or disk writes', () => fixture(async (f, r) => {
    await assert.rejects(f.downloadToFile(r), code('DOWNLOAD_ORIGIN_NOT_APPROVED'));
    assert.equal(f.lookups.length, 0); await absent(r.targetFile);
  }, []));
  it('validates expected size and digest before network activity', () => fixture(async (f, r) => {
    for (const expectedSize of [0, -1, 1.5, Infinity, 2**31]) await assert.rejects(f.downloadToFile({...r, expectedSize}), code('DOWNLOAD_SIZE_INVALID'));
    await assert.rejects(f.downloadToFile({...r, expectedSha256: 'x'}), code('DOWNLOAD_DIGEST_INVALID'));
    assert.equal(f.calls.length, 0); await absent(r.targetFile);
  }));
  it('rejects mixed public/private and mixed IPv4/IPv6 DNS answers', () => fixture(async (f, r) => {
    for (const other of [{address:'10.0.0.2',family:4},{address:'2001:4860:4860::8888',family:6}]) {
      f.answers['download.example.org'] = [{address:'8.8.8.8',family:4},other];
      await assert.rejects(f.downloadToFile(r), code('DOWNLOAD_DNS_UNSAFE')); await absent(r.targetFile);
    }
    assert.equal(f.calls.length, 0);
  }));
  it('reauthorizes and resolves approved redirect destinations', () => fixture(async (f,r) => {
    f.answers['cdn.example.org'] = [{address:'1.1.1.1',family:4}];
    f.responses.push(() => reply([],302,{location:cdn+'/engine.zip'}), () => reply([bytes]));
    await f.downloadToFile(r);
    assert.deepEqual(f.lookups,['download.example.org','cdn.example.org']);
    assert.equal(f.calls[1].pinned,'1.1.1.1');
  }));
  it('rejects unapproved, insecure and private-DNS redirects', () => fixture(async (f,r) => {
    for (const [location, expected] of [['https://evil.example.org/a','DOWNLOAD_ORIGIN_NOT_APPROVED'],['http://download.example.org/a','DOWNLOAD_URL_UNSAFE'],[cdn+'/a','DOWNLOAD_DNS_UNSAFE']]) {
      f.answers['cdn.example.org']=[{address:'127.0.0.1',family:4}];
      f.responses.push(() => reply([],302,{location}));
      await assert.rejects(f.downloadToFile(r),code(expected)); await absent(r.targetFile);
    }
    assert.equal(f.calls.length,3);
  }));
  it('limits redirect loops', () => fixture(async (f,r) => {
    for(let i=0;i<4;i++) f.responses.push(() => reply([],302,{location:'/again'}));
    await assert.rejects(f.downloadToFile(r),code('DOWNLOAD_HTTP_REJECTED')); assert.equal(f.calls.length,4); await absent(r.targetFile);
  }));
  it('rejects incorrect hash, short body and oversize chunk without retry', () => fixture(async (f,r) => {
    f.responses.push(() => reply([Buffer.alloc(bytes.length)]), () => reply([bytes.subarray(0,2)]), () => reply([Buffer.concat([bytes,bytes])]));
    for(const expected of ['DOWNLOAD_HASH_MISMATCH','DOWNLOAD_SIZE_MISMATCH','DOWNLOAD_SIZE_EXCEEDED']) { await assert.rejects(f.downloadToFile(r),code(expected)); await absent(r.targetFile); }
    assert.equal(f.calls.length,3);
  }));
  it('rejects mismatched content length and content encoding', () => fixture(async (f,r) => {
    f.responses.push(() => reply([bytes],200,{'content-length':'1'}), () => reply([bytes],200,{'content-encoding':'gzip'}));
    await assert.rejects(f.downloadToFile(r),code('DOWNLOAD_SIZE_MISMATCH')); await absent(r.targetFile);
    await assert.rejects(f.downloadToFile(r),code('DOWNLOAD_HTTP_REJECTED')); await absent(r.targetFile);
  }));
  it('retries a transient mid-body reset from byte zero with fresh DNS', () => fixture(async (f,r) => {
    f.responses.push(() => Object.assign(Readable.from((async function*(){yield bytes.subarray(0,5); throw err('ECONNRESET');})()),{statusCode:200,headers:{}}) as unknown as IncomingMessage, () => reply([bytes]));
    const attempts: number[]=[];
    await f.downloadToFile({...r,onProgress:p=>{if(p.bytesReceived===0)attempts.push(p.attempt);}});
    assert.deepEqual(attempts,[1,2]); assert.equal(f.lookups.length,2); assert.deepEqual(await fs.readFile(r.targetFile),bytes);
  }));
  it('bounds retries for temporary HTTP errors and does not retry permanent errors', () => fixture(async (f,r) => {
    for(let i=0;i<3;i++) f.responses.push(() => reply([],503));
    await assert.rejects(f.downloadToFile(r),code('DOWNLOAD_HTTP_REJECTED')); assert.equal(f.calls.length,3); await absent(r.targetFile);
    f.responses.push(() => reply([],404)); await assert.rejects(f.downloadToFile(r),code('DOWNLOAD_HTTP_REJECTED')); assert.equal(f.calls.length,4);
  }));
  it('honors cancellation before opening and while streaming', () => fixture(async (f,r) => {
    const initial=new AbortController(); initial.abort();
    await assert.rejects(f.downloadToFile({...r,signal:initial.signal}),code('DOWNLOAD_CANCELLED')); await absent(r.targetFile);
    const controller=new AbortController();
    const stream=Object.assign(new PassThrough(),{statusCode:200,headers:{}}); stream.write(bytes.subarray(0,4));
    f.responses.push(() => stream as unknown as IncomingMessage);
    await assert.rejects(f.downloadToFile({...r,signal:controller.signal,onProgress:p=>{if(p.bytesReceived)controller.abort();}}),code('DOWNLOAD_CANCELLED'));
    assert.equal(stream.destroyed,true); await absent(r.targetFile);
  }));
  it('bounds hung DNS and honors cancellation while DNS is pending', () => fixture(async (f,r) => {
    f.resolver=()=>new Promise(()=>{});
    await assert.rejects(f.downloadToFile(r),code('DOWNLOAD_TIMEOUT')); assert.equal(f.lookups.length,3); await absent(r.targetFile);
    const controller=new AbortController(); const timer=setTimeout(()=>controller.abort(),10);
    try { await assert.rejects(f.downloadToFile({...r,signal:controller.signal}),code('DOWNLOAD_CANCELLED')); } finally {clearTimeout(timer);}
    await absent(r.targetFile);
  }));
  it('bounds the total transfer time when the response body stalls', () => fixture(async (f,r) => {
    const stream=Object.assign(new PassThrough(),{statusCode:200,headers:{}}); f.responses.push(()=>stream as unknown as IncomingMessage);
    await assert.rejects(f.downloadToFile(r),code('DOWNLOAD_TIMEOUT')); assert.equal(stream.destroyed,true); await absent(r.targetFile);
  }));
  it('does not overwrite or delete a preexisting file or symlink', () => fixture(async (f,r) => {
    await fs.writeFile(r.targetFile,'keep'); await assert.rejects(f.downloadToFile(r),code('DOWNLOAD_WRITE_FAILED'));
    assert.equal(await fs.readFile(r.targetFile,'utf8'),'keep');
    const other=r.targetFile+'.original'; await fs.rename(r.targetFile,other); await fs.symlink(other,r.targetFile);
    await assert.rejects(f.downloadToFile(r),code('DOWNLOAD_WRITE_FAILED')); assert.equal(await fs.readFile(other,'utf8'),'keep'); assert.equal(f.calls.length,0);
  }));
  it('shares the transport for approved catalog without requiring new allowlist or permitting redirects', () => fixture(async (f,r) => {
    f.responses.push(()=>reply([bytes])); await f.fetchToFile('fixture',sha,r.targetFile); assert.deepEqual(await fs.readFile(r.targetFile),bytes);
    await fs.unlink(r.targetFile); f.responses.push(()=>reply([],302,{location:'/other'}));
    await assert.rejects(f.fetchToFile('fixture',sha,r.targetFile),code('CATALOG_HTTP_REJECTED')); await absent(r.targetFile);
  }, []));
  it('retries temporary DNS failures but rejects permanent TLS errors without retry', () => fixture(async (f,r) => {
    let n=0; f.resolver=async()=>{if(++n===1)throw err('EAI_AGAIN');return [{address:'8.8.8.8',family:4}];};
    f.responses.push(()=>{throw err('CERT_HAS_EXPIRED');});
    await assert.rejects(f.downloadToFile(r),code('DOWNLOAD_FAILED'));
    assert.equal(f.lookups.length,2); assert.equal(f.calls.length,1); await absent(r.targetFile);
  }));
  it('does not retry progress callback or local filesystem failures', () => fixture(async (f,r) => {
    await assert.rejects(f.downloadToFile({...r,targetFile:r.targetFile+'/missing.zip'}),code('DOWNLOAD_WRITE_FAILED'));
    assert.equal(f.calls.length,0);
    f.responses.push(()=>reply([bytes]));
    await assert.rejects(f.downloadToFile({...r,onProgress:p=>{if(p.bytesReceived)throw new Error('fixture');}}),code('DOWNLOAD_PROGRESS_FAILED'));
    assert.equal(f.calls.length,1); await absent(r.targetFile);
  }));
  it('copies catalog configuration so callers cannot change approved bytes or URL later', async () => {
    const item={...catalog[0],package:{...catalog[0].package}};
    const f=new BrowserArtifactFetcher([item],[]);
    item.url=cdn+'/changed'; item.package.artifactSha256='f'.repeat(64);
    assert.equal(f.get('fixture').url,catalog[0].url); assert.equal(f.get('fixture').package.artifactSha256,sha);
  });
  it('keeps catalog digest error mapping and cleans up failed output', () => fixture(async (f,r) => {
    f.responses.push(()=>reply([Buffer.alloc(bytes.length)])); await assert.rejects(f.fetchToFile('fixture',sha,r.targetFile),code('CATALOG_HASH_MISMATCH')); await absent(r.targetFile);
  }));
});
