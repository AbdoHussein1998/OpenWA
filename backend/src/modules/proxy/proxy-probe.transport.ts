import { Resolver } from 'node:dns/promises';
import { request, Agent } from 'node:https';
import { connect as tcpConnect, isIP, Socket } from 'node:net';
import { connect as tlsConnect, checkServerIdentity, TLSSocket } from 'node:tls';
import type { ProxyNetworkConfig } from '../../engine/network/effective-network-config';
import { allowedProxyAddress, bareHost, publicAddress } from './proxy-configuration.policy';

export type ProbeFailure = 'DNS' | 'CONNECT' | 'AUTH' | 'TLS' | 'EGRESS' | 'TIMEOUT' | 'CONFIG';
export type ProbeResult = { ok: true; ip: string; latencyMs: number } | { ok: false; code: ProbeFailure; latencyMs: number };
class ProbeError extends Error { constructor(readonly code: ProbeFailure) { super(code); } }
const fail = (code: ProbeFailure): never => { throw new ProbeError(code); };
const MAX_HEADER = 8192;
const MAX_BODY = 4096;

async function addresses(resolver: Resolver, host: string): Promise<string[]> {
  if (isIP(host)) return [host];
  const resolve = async (family: 4 | 6) => {
    try { return await (family === 4 ? resolver.resolve4(host) : resolver.resolve6(host)); }
    catch (e) { if (['ENODATA','ENOTFOUND'].includes((e as NodeJS.ErrnoException).code ?? '')) return []; throw new ProbeError('DNS'); }
  };
  const result = (await Promise.all([resolve(4),resolve(6)])).flat();
  if (!result.length || result.length > 64) fail('DNS');
  return result;
}
function ready(socket: Socket, event: 'connect' | 'secureConnect', code: ProbeFailure): Promise<void> {
  return new Promise((resolve,reject) => {
    const clean = () => { socket.off(event,ok); socket.off('error',bad); socket.off('close',bad); };
    const ok = () => { clean(); resolve(); }; const bad = () => { clean(); reject(new ProbeError(code)); };
    socket.once(event,ok); socket.once('error',bad); socket.once('close',bad);
    if (socket.destroyed) bad();
  });
}
function read(socket: Socket, n: number): Promise<Buffer> {
  return new Promise((resolve,reject) => {
    const clean = () => { socket.off('readable',take); socket.off('end',bad); socket.off('close',bad); socket.off('error',bad); };
    const bad = () => { clean(); reject(new ProbeError('CONNECT')); };
    const take = () => { const chunk = socket.read(n) as Buffer | null; if (chunk) { clean(); if (chunk.length !== n) reject(new ProbeError('CONNECT')); else resolve(chunk); } else if (socket.destroyed || socket.readableEnded) bad(); };
    socket.on('readable',take); socket.once('end',bad); socket.once('close',bad); socket.once('error',bad); take();
  });
}
function ipBytes(ip: string): Buffer {
  if (isIP(ip) === 4) return Buffer.from(ip.split('.').map(Number));
  if (isIP(ip) !== 6) return fail('DNS');
  // WHATWG canonical IPv6 removes dotted tails; expand the single zero run.
  const raw = new URL(`http://[${ip}]/`).hostname.slice(1,-1);
  const [left,right] = raw.split('::'); const a = left ? left.split(':') : []; const b = right ? right.split(':') : [];
  const words = right === undefined ? a : [...a,...Array(8-a.length-b.length).fill('0'),...b];
  const out = Buffer.alloc(16); words.forEach((word,i) => out.writeUInt16BE(parseInt(word,16),i*2)); return out;
}
async function tunnel(socket: Socket, network: ProxyNetworkConfig, destination: string): Promise<void> {
  if (network.protocol === 'http' || network.protocol === 'https') {
    const authority = `${isIP(destination) === 6 ? `[${destination}]` : destination}:443`;
    const auth = network.authentication ? `Proxy-Authorization: Basic ${Buffer.from(`${network.authentication.username}:${network.authentication.password}`).toString('base64')}\r\n` : '';
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth}\r\n`);
    const header = Buffer.alloc(MAX_HEADER); let length = 0;
    while (length < MAX_HEADER) {
      header[length++] = (await read(socket,1))[0];
      if (length >= 4 && header.subarray(length-4,length).equals(Buffer.from('\r\n\r\n'))) {
        const status = /^HTTP\/1\.[01] (\d{3})(?: |\r\n)/.exec(header.subarray(0,length).toString('latin1'))?.[1];
        if (status === '407') fail('AUTH'); if (status !== '200') fail('CONNECT'); return;
      }
    }
    fail('CONNECT');
  }
  if (network.protocol === 'socks4') {
    if (isIP(destination) !== 4 || network.authentication) fail('CONFIG');
    socket.write(Buffer.concat([Buffer.from([4,1,1,187]),ipBytes(destination),Buffer.from([0])]));
    const result = await read(socket,8); if (result[0] !== 0 || result[1] !== 90) fail('CONNECT'); return;
  }
  const auth = network.authentication;
  const method = auth ? 2 : 0; socket.write(Buffer.from([5,1,method]));
  const selected = await read(socket,2); if (selected[0] !== 5 || selected[1] !== method) fail(auth ? 'AUTH' : 'CONNECT');
  if (auth) {
    const u = Buffer.from(auth.username), p = Buffer.from(auth.password);
    socket.write(Buffer.concat([Buffer.from([1,u.length]),u,Buffer.from([p.length]),p]));
    const result = await read(socket,2); if (result[0] !== 1 || result[1] !== 0) fail('AUTH');
  }
  socket.write(Buffer.concat([Buffer.from([5,1,0,isIP(destination) === 4 ? 1 : 4]),ipBytes(destination),Buffer.from([1,187])]));
  const result = await read(socket,4); if (result[0] !== 5 || result[1] !== 0 || result[2] !== 0) fail('CONNECT');
  const size = result[3] === 1 ? 4 : result[3] === 4 ? 16 : result[3] === 3 ? (await read(socket,1))[0] : fail('CONNECT');
  await read(socket,size+2);
}
function tlsOver(socket: Socket, host: string): TLSSocket {
  return tlsConnect({ socket, ...(isIP(host) ? {} : { servername: host }), rejectUnauthorized: true,
    checkServerIdentity: (_ignored, cert) => checkServerIdentity(host,cert), ALPNProtocols: ['http/1.1'] });
}
async function fetchIp(socket: TLSSocket, url: URL): Promise<string> {
  const agent = new Agent({ keepAlive: false, maxSockets: 1 }); let used = false;
  // A second connection is never allowed. All HTTP traffic uses the already verified tunnel.
  agent.createConnection = () => { if (used) throw new ProbeError('CONNECT'); used = true; return socket; };
  try {
    return await new Promise<string>((resolve,reject) => {
      const bad = () => reject(new ProbeError('EGRESS'));
      const req = request(url,{ agent, method: 'GET', headers: { accept: 'text/plain', 'accept-encoding': 'identity', connection: 'close' }, maxHeaderSize: MAX_HEADER },res => {
        res.on('error',bad); res.on('aborted',bad);
        if (res.statusCode !== 200 || (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity')) { res.destroy(); bad(); return; }
        const chunks: Buffer[] = []; let size = 0;
        res.on('data',(chunk: Buffer) => { size += chunk.length; if (size > MAX_BODY) { res.destroy(); bad(); } else chunks.push(chunk); });
        res.on('end',() => { const ip = Buffer.concat(chunks).toString('utf8').trim(); if (!isIP(ip) || ip.includes('%')) bad(); else resolve(ip); });
      });
      req.on('error',bad); req.end();
    });
  } finally { agent.destroy(); }
}
export async function probeProxy(network: ProxyNetworkConfig, url: URL, internal: ReadonlySet<string>, timeoutMs = 10_000): Promise<ProbeResult> {
  const began = performance.now(); const elapsed = () => Math.round(performance.now()-began);
  const resolver = new Resolver({ timeout: 2000, tries: 1 }); const sockets: Socket[] = [];
  let expired = false; let timer: ReturnType<typeof setTimeout> | undefined;
  const track = <T extends Socket>(socket: T): T => { sockets.push(socket); socket.on('error',() => undefined); if (expired) socket.destroy(); return socket; };
  const cleanup = () => { resolver.cancel(); for (const socket of sockets.reverse()) socket.destroy(); };
  try {
    const ip = await Promise.race([new Promise<never>((_,reject) => { timer = setTimeout(() => { expired = true; cleanup(); reject(new ProbeError('TIMEOUT')); },timeoutMs); }), (async () => {
      const host = bareHost(network.host);
      const [proxyIps,egressIps] = await Promise.all([addresses(resolver,host),addresses(resolver,url.hostname)]);
      if (proxyIps.some(ip => !allowedProxyAddress(ip,internal)) || egressIps.some(ip => !publicAddress(ip))) fail('CONFIG');
      const destination = egressIps.find(ip => network.protocol !== 'socks4' || isIP(ip) === 4); if (!destination) return fail('CONFIG');
      if (expired) return fail('TIMEOUT');
      // DNS is never consulted again: TCP and CONNECT/SOCKS both use pinned IP literals.
      let socket: Socket = track(tcpConnect({ host: proxyIps[0],port: network.port })); await ready(socket,'connect','CONNECT');
      if (network.protocol === 'https') { socket = track(tlsOver(socket,host)); await ready(socket,'secureConnect','TLS'); }
      await tunnel(socket,network,destination);
      const secured = track(tlsOver(socket,url.hostname)); await ready(secured,'secureConnect','TLS');
      return fetchIp(secured,url);
    })()]);
    return { ok: true, ip, latencyMs: elapsed() };
  } catch (error) { return { ok: false, code: expired ? 'TIMEOUT' : error instanceof ProbeError ? error.code : 'CONNECT', latencyMs: elapsed() }; }
  finally { clearTimeout(timer); cleanup(); }
}
