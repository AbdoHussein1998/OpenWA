import { Resolver } from 'node:dns/promises';
import { request, Agent } from 'node:https';
import { request as httpRequest, Agent as HttpAgent } from 'node:http';
import { connect as tcpConnect, isIP, Socket } from 'node:net';
import { connect as tlsConnect, checkServerIdentity, TLSSocket } from 'node:tls';
import type { ProxyNetworkConfig } from '../../engine/network/effective-network-config';
import { allowedProxyAddress, bareHost, publicAddress, readProbeTimeoutMs } from './proxy-configuration.policy';

export type ProbeFailure = 'DNS' | 'CONNECT' | 'AUTH' | 'TLS' | 'EGRESS' | 'TIMEOUT' | 'CONFIG' | 'PORT_BLOCKED' | 'HTTP_ONLY' | 'TUNNEL_TIMEOUT' | 'TUNNEL_REFUSED'
  | 'RESTRICTED' | 'EGRESS_DENIED' | 'CERTIFICATE' | 'PROXY_CERTIFICATE' | 'OFFLINE' | 'CONNECT_TIMEOUT' | 'TLS_TIMEOUT' | 'EGRESS_TIMEOUT' | 'PROXY_TLS_TIMEOUT' | 'PROXY_TLS' | 'DESTINATION_TLS';
export type ProbeResult = { ok: true; ip: string; latencyMs: number } | { ok: false; code: ProbeFailure; latencyMs: number; reason?: string };
class ProbeError extends Error { constructor(readonly code: ProbeFailure, readonly reason?: string) { super(code); } }
const fail = (code: ProbeFailure, reason?: string): never => { throw new ProbeError(code, reason); };
const MAX_HEADER = 8192;
const MAX_DESTINATION_HEADER = 32768;
const MAX_BODY = 4096;
const safeReason = (error?: NodeJS.ErrnoException): string | undefined =>
  error?.code && /^[A-Z0-9_]{1,32}$/.test(error.code) ? error.code : undefined;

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
    const ok = () => { clean(); resolve(); };
    const bad = (error?: NodeJS.ErrnoException | boolean) => {
      clean();
      const reason = typeof error === 'object' ? error.code : undefined;
      if (event === 'connect' && reason === 'ECONNREFUSED') return reject(new ProbeError('OFFLINE'));
      if (event === 'connect' && reason === 'ETIMEDOUT') return reject(new ProbeError('CONNECT_TIMEOUT'));
      if (event === 'secureConnect' && reason && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER/.test(reason)) {
        return reject(new ProbeError(code === 'PROXY_TLS' ? 'PROXY_CERTIFICATE' : 'CERTIFICATE'));
      }
      reject(new ProbeError(code));
    };
    socket.once(event,ok); socket.once('error',bad); socket.once('close',bad);
    if (socket.destroyed) bad();
  });
}
function read(socket: Socket, n: number): Promise<Buffer> {
  return new Promise((resolve,reject) => {
    const clean = () => { socket.off('readable',take); socket.off('end',onEnd); socket.off('close',onClose); socket.off('error',onError); };
    const bad = (reason: string) => { clean(); reject(new ProbeError('CONNECT',reason)); };
    const onEnd = () => bad('EOF');
    const onClose = () => bad('CLOSED');
    const onError = (error?: NodeJS.ErrnoException) => bad(safeReason(error) ?? 'SOCKET_ERROR');
    const take = () => {
      const chunk = socket.read(n) as Buffer | null;
      if (chunk) { clean(); if (chunk.length !== n) reject(new ProbeError('CONNECT','SHORT_READ')); else resolve(chunk); }
      else if (socket.destroyed || socket.readableEnded) bad('EOF');
    };
    socket.on('readable',take); socket.once('end',onEnd); socket.once('close',onClose); socket.once('error',onError); take();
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
async function tunnel(socket: Socket, network: ProxyNetworkConfig, destination: string, hostname: string): Promise<void> {
  if (network.protocol === 'http' || network.protocol === 'https') {
    // Send the destination hostname on HTTP(S) CONNECT so proxies that reject IP-literal CONNECT succeed.
    // Pre-flight DNS validation still rejects non-public destinations; the proxy TCP hop stays pinned to proxyIps[0].
    const target = bareHost(hostname);
    const authority = `${isIP(target) === 6 ? `[${target}]` : target}:443`;
    const auth = network.authentication ? `Proxy-Authorization: Basic ${Buffer.from(`${network.authentication.username}:${network.authentication.password}`).toString('base64')}\r\n` : '';
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth}\r\n`);
    const header = Buffer.alloc(MAX_HEADER); let length = 0;
    while (length < MAX_HEADER) {
      header[length++] = (await read(socket,1))[0];
      if (length >= 4 && header.subarray(length-4,length).equals(Buffer.from('\r\n\r\n'))) {
        const status = /^HTTP\/1\.[01] (\d{3})(?: |\r\n)/.exec(header.subarray(0,length).toString('latin1'))?.[1];
        if (status === '407') fail('AUTH','HTTP_407');
        if (status === '403') fail('RESTRICTED','HTTP_403');
        if (status !== '200') fail('TUNNEL_REFUSED',status ? `HTTP_${status}` : 'INVALID_REPLY');
        return;
      }
    }
    fail('CONNECT','HEADER_TOO_LARGE');
  }
  if (network.protocol === 'socks4') {
    if (isIP(destination) !== 4 || network.authentication) fail('CONFIG');
    socket.write(Buffer.concat([Buffer.from([4,1,1,187]),ipBytes(destination),Buffer.from([0])]));
    const result = await read(socket,8); if (result[0] !== 0 || result[1] !== 90) fail('CONNECT'); return;
  }
  const auth = network.authentication;
  const method = auth ? 2 : 0; socket.write(Buffer.from([5,1,method]));
  const selected = await read(socket,2); if (selected[0] !== 5) fail('TUNNEL_REFUSED');
  if (selected[1] !== method) fail('AUTH');
  if (auth) {
    const u = Buffer.from(auth.username), p = Buffer.from(auth.password);
    socket.write(Buffer.concat([Buffer.from([1,u.length]),u,Buffer.from([p.length]),p]));
    const result = await read(socket,2); if (result[0] !== 1 || result[1] !== 0) fail('AUTH');
  }
  socket.write(Buffer.concat([Buffer.from([5,1,0,isIP(destination) === 4 ? 1 : 4]),ipBytes(destination),Buffer.from([1,187])]));
  const result = await read(socket,4); if (result[0] === 5 && result[1] === 2) fail('RESTRICTED');
  if (result[0] !== 5 || result[1] !== 0 || result[2] !== 0) fail('TUNNEL_REFUSED');
  const size = result[3] === 1 ? 4 : result[3] === 4 ? 16 : result[3] === 3 ? (await read(socket,1))[0] : fail('CONNECT');
  await read(socket,size+2);
}
function tlsOver(socket: Socket, host: string): TLSSocket {
  return tlsConnect({ socket, ...(isIP(host) ? {} : { servername: host }), rejectUnauthorized: true,
    checkServerIdentity: (_ignored, cert) => checkServerIdentity(host,cert), ALPNProtocols: ['http/1.1'] });
}
async function requestThroughProxy(socket: Socket, url: URL, mode:'exit'|'head', forward?: { destination:string; network:ProxyNetworkConfig }): Promise<string|number> {
  const agent = forward ? new HttpAgent({keepAlive:false,maxSockets:1}) : new Agent({keepAlive:false,maxSockets:1});
  let used = false;
  // A second connection is never allowed. All HTTP traffic uses the already verified tunnel.
  agent.createConnection = () => { if (used) throw new ProbeError('CONNECT'); used = true; return socket; };
  try {
    return await new Promise<string|number>((resolve,reject) => {
      const bad = (reason?: string | NodeJS.ErrnoException) =>
        reject(new ProbeError('EGRESS',typeof reason === 'string' ? reason : safeReason(reason)));
      const headers: Record<string,string> = {accept:'text/plain','accept-encoding':'identity',connection:'close'};
      // WhatsApp Web sends >8 KiB of CSP/reporting response headers on HEAD /; keep CONNECT and exit-IP probes at 8 KiB.
      const options = {agent, method:mode==='head'?'HEAD':'GET', headers, maxHeaderSize:mode==='head'?MAX_DESTINATION_HEADER:MAX_HEADER};
      // The diagnostic sends no application data, URL path, cookies or credentials.
      // A plain HTTP response can be forged and never qualifies for deployment.
      const req = forward ? httpRequest({...options, host:forward.network.host,port:forward.network.port,
        path:'http://' + (isIP(forward.destination) === 6 ? '['+forward.destination+']' : forward.destination) + '/',
        headers:{...headers,host:url.hostname}}) : request(url,options);
      req.on('response',res => {
        res.on('error',bad); res.on('aborted',()=>bad('ABORTED'));
        if (mode==='head' && res.statusCode) {
          // Observe the HTTPS response only. Never follow redirects or read page content.
          resolve(res.statusCode);
          res.destroy();
          return;
        }
        if (res.statusCode === 403 || res.statusCode === 407) {
          reject(new ProbeError(res.statusCode === 407 ? 'AUTH' : 'EGRESS_DENIED',`HTTP_${res.statusCode}`));
          res.destroy();
          return;
        }
        if (res.statusCode !== 200) { res.destroy(); bad(res.statusCode ? `HTTP_${res.statusCode}` : 'INVALID_REPLY'); return; }
        if (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity') { res.destroy(); bad('INVALID_ENCODING'); return; }
        const chunks: Buffer[] = []; let size = 0;
        res.on('data',(chunk: Buffer) => { size += chunk.length; if (size > MAX_BODY) { res.destroy(); bad('BODY_TOO_LARGE'); } else chunks.push(chunk); });
        res.on('end',() => { const ip = Buffer.concat(chunks).toString('utf8').trim(); if (!isIP(ip) || ip.includes('%')) bad('INVALID_IP'); else resolve(ip); });
      });
      req.on('error',bad); req.end();
    });
  } finally { agent.destroy(); }
}
export const diagnosticHosts = ['google.com','web.whatsapp.com'] as const;
type DiagnosticHost = typeof diagnosticHosts[number];
export type DestinationResult = {host:DiagnosticHost;latencyMs:number} &
  ({httpStatus:number} | {code:ProbeFailure;reason?:string});

export async function probeProxy(network: ProxyNetworkConfig, url: URL, internal: ReadonlySet<string>, timeoutMs = readProbeTimeoutMs()): Promise<ProbeResult> {
  const result = await runProbe(network,url,internal,timeoutMs,'exit');
  if (!result.ok) return result;
  if (typeof result.value !== 'string') return fail('EGRESS');
  return {ok:true,ip:result.value,latencyMs:result.latencyMs};
}

export async function probeDestination(network: ProxyNetworkConfig, host: DiagnosticHost, internal: ReadonlySet<string>, timeoutMs:number): Promise<DestinationResult> {
  if (!diagnosticHosts.includes(host)) return fail('CONFIG');
  const result = await runProbe(network,new URL('https://'+host+'/'),internal,timeoutMs,'head');
  const latencyMs = result.latencyMs;
  if (!result.ok) return {host,latencyMs,code:result.code,...(result.reason ? {reason:result.reason} : {})};
  if (typeof result.value !== 'number') return fail('EGRESS');
  return {host,latencyMs,httpStatus:result.value};
}

async function runProbe(network: ProxyNetworkConfig, url:URL, internal:ReadonlySet<string>, timeoutMs:number, mode:'exit'|'head'):
  Promise<{ok:true;value:string|number;latencyMs:number} | Extract<ProbeResult,{ok:false}>> {
  const began = performance.now(); const elapsed = () => Math.round(performance.now()-began);
  const resolver = new Resolver({ timeout: 2000, tries: 1 }); const sockets: Socket[] = [];
  let forwarding: {proxyIp:string;destination:string} | undefined;
  let timeoutCode: ProbeFailure = 'DNS';
  let expired = false; let timer: ReturnType<typeof setTimeout> | undefined;
  const track = <T extends Socket>(socket: T): T => { sockets.push(socket); socket.on('error',() => undefined); if (expired) socket.destroy(); return socket; };
  const cleanup = () => { resolver.cancel(); for (const socket of sockets.reverse()) socket.destroy(); };
  try {
    const value = await Promise.race([new Promise<never>((_,reject) => { timer = setTimeout(() => { expired = true; cleanup(); reject(new ProbeError('TIMEOUT')); },timeoutMs); }), (async () => {
      const host = bareHost(network.host);
      const [proxyIps,egressIps] = await Promise.all([addresses(resolver,host),addresses(resolver,url.hostname)]);
      if (proxyIps.some(ip => !allowedProxyAddress(ip,internal)) || egressIps.some(ip => !publicAddress(ip))) fail('CONFIG');
      const destination = egressIps.find(ip => network.protocol !== 'socks4' || isIP(ip) === 4); if (!destination) return fail('CONFIG');
      if (expired) return fail('TIMEOUT');
      // Proxy TCP hop is pinned to proxyIps[0]; HTTP(S) CONNECT sends url.hostname, SOCKS uses destination IP.
      timeoutCode = 'CONNECT_TIMEOUT';
      let socket: Socket = track(tcpConnect({ host: proxyIps[0],port: network.port })); await ready(socket,'connect','CONNECT');
      if (network.protocol === 'https') {
        timeoutCode = 'PROXY_TLS_TIMEOUT';
        socket = track(tlsOver(socket,host));
        await ready(socket,'secureConnect','PROXY_TLS');
      }
      timeoutCode = 'TUNNEL_TIMEOUT';
      if (network.protocol === 'http' || network.protocol === 'https') {
        forwarding = {proxyIp:proxyIps[0],destination};
      }
      await tunnel(socket,network,destination,url.hostname);
      forwarding = undefined;
      timeoutCode = 'TLS_TIMEOUT';
      const secured = track(tlsOver(socket,url.hostname)); await ready(secured,'secureConnect','DESTINATION_TLS');
      timeoutCode = 'EGRESS_TIMEOUT';
      return requestThroughProxy(secured,url,mode);
    })()]);
    return { ok: true, value, latencyMs: elapsed() };
  } catch (error) {
    let code: ProbeFailure = expired ? timeoutCode : error instanceof ProbeError ? error.code : 'CONNECT';
    const reason = expired ? undefined : error instanceof ProbeError ? error.reason : undefined;
    if (code === 'CONNECT' && (timeoutCode as ProbeFailure) === 'TUNNEL_TIMEOUT') code = 'TUNNEL_REFUSED';
    if (mode==='head' || !forwarding || code === 'AUTH' || code === 'RESTRICTED') return {ok:false,code,latencyMs:elapsed(),...(reason ? {reason} : {})};
    if (timer) clearTimeout(timer);
    cleanup();
    const {proxyIp,destination} = forwarding;
    // One extra connection, only to the same pinned, anonymous HTTP(S) proxy.
    // Never downgrade authenticated requests or forward credentials in plaintext.
    if (!network.authentication) {
      const diagnostic = tcpConnect({host:proxyIp,port:network.port});
      diagnostic.on('error',()=>undefined);
      const deadline = setTimeout(()=>diagnostic.destroy(),Math.min(timeoutMs,4000));
      try {
        await ready(diagnostic,'connect','CONNECT');
        let transport: Socket = diagnostic;
        if (network.protocol === 'https') {
          transport = tlsOver(diagnostic,bareHost(network.host));
          transport.on('error',()=>undefined);
          await ready(transport,'secureConnect','TLS');
        }
        await requestThroughProxy(transport,url,'exit',{destination,network});
        return {ok:false,code:'HTTP_ONLY',latencyMs:elapsed()};
      } catch { /* Keep the original tunnel failure. */ }
      finally { clearTimeout(deadline); diagnostic.destroy(); }
    }
    return {ok:false,code,latencyMs:elapsed(),...(reason ? {reason} : {})};
  }
  finally { clearTimeout(timer); cleanup(); }
}
