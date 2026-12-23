import { Resolver } from 'node:dns/promises';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import type * as tls from 'node:tls';
import { configuredNetwork } from './proxy-configuration.policy';
import { probeProxy, probeDestination } from './proxy-probe.transport';

let mockTlsPassthrough = false;
jest.mock('node:tls', () => {
  const actual = jest.requireActual<typeof import('node:tls')>('node:tls');
  return {
    ...actual,
    connect: (options: tls.ConnectionOptions) => {
      if (!mockTlsPassthrough) return actual.connect(options);
      const socket = options.socket!;
      process.nextTick(() => socket.emit('secureConnect'));
      return Object.assign(socket, { encrypted: true, authorized: true }) as tls.TLSSocket;
    },
  };
});

describe('HTTP forwarding diagnostics', () => {
  let server: Server;
  let port: number;
  let forwards: number;
  const url = new URL('https://egress.example/private-path');
  const internal = new Set(['127.0.0.1']);
  beforeEach(async () => {
    jest.spyOn(Resolver.prototype,'resolve4').mockResolvedValue(['1.1.1.1'] as never);
    jest.spyOn(Resolver.prototype,'resolve6').mockResolvedValue([]);
    forwards = 0;
    server = createServer((req,res) => {
      forwards++;
      expect(req.url).toBe('http://1.1.1.1/');
      expect(req.headers['proxy-authorization']).toBeUndefined();
      res.end('1.1.1.1');
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    port = (server.address() as {port:number}).port;
  });
  afterEach(async () => {
    mockTlsPassthrough = false;
    jest.restoreAllMocks();
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  });
  it('sends destination hostname for HTTP CONNECT and does not try HTTP after failure',async()=>{
    const seen:string[]=[];
    server.on('connect',(req,socket)=>{seen.push(req.url!);socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');});
    const result=await probeDestination(configuredNetwork('http','127.0.0.1',port),'web.whatsapp.com',internal,1000);
    expect(result).toMatchObject({host:'web.whatsapp.com',code:'RESTRICTED',reason:'HTTP_403'});
    expect(seen).toEqual(['web.whatsapp.com:443']);
    expect(forwards).toBe(0);
  });
  it('accepts HTTP/1.0 200 OK for hostname CONNECT even when IP-literal CONNECT is reset',async()=>{
    const seen:string[]=[];
    server.on('connect',(req,socket)=>{
      seen.push(req.url!);
      if (/^\d+\.\d+\.\d+\.\d+:443$/.test(req.url!)) { socket.resetAndDestroy(); return; }
      socket.on('error',()=>undefined);
      socket.write('HTTP/1.0 200 OK\r\n\r\n',()=>{ socket.destroy(); });
    });
    const result=await probeDestination(configuredNetwork('http','127.0.0.1',port,{username:'example',password:'fixture'}),'web.whatsapp.com',internal,1000);
    expect(seen).toEqual(['web.whatsapp.com:443']);
    expect(result).toMatchObject({host:'web.whatsapp.com',code:'DESTINATION_TLS'});
  });
  it('reports a safe socket error reason when the proxy resets CONNECT',async()=>{
    server.on('connect',(_req,socket)=>socket.resetAndDestroy());
    const network=configuredNetwork('http','127.0.0.1',port,{username:'example',password:'fixture'});
    expect(await probeProxy(network,url,internal,1000)).toMatchObject({ok:false,code:'TUNNEL_REFUSED',reason:'ECONNRESET'});
    expect(forwards).toBe(0);
  });
  it('reports a safe HTTP status reason on non-200 CONNECT refusal',async()=>{
    server.on('connect',(_req,socket)=>socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
    const network=configuredNetwork('http','127.0.0.1',port,{username:'example',password:'fixture'});
    expect(await probeProxy(network,url,internal,1000)).toMatchObject({ok:false,code:'TUNNEL_REFUSED',reason:'HTTP_502'});
    expect(forwards).toBe(0);
  });
  it('rejects non-public destination DNS before connecting to the proxy',async()=>{
    jest.spyOn(Resolver.prototype,'resolve4').mockResolvedValue(['169.254.169.254'] as never);
    let connected=false;
    server.on('connection',()=>{connected=true;});
    expect(await probeDestination(configuredNetwork('http','127.0.0.1',port),'web.whatsapp.com',internal,1000)).toMatchObject({host:'web.whatsapp.com',code:'CONFIG'});
    expect(connected).toBe(false);
  });
  it('accepts destination HEAD responses with headers over 8 KiB',async()=>{
    mockTlsPassthrough=true;
    server.on('connect',(_req,socket)=>{
      socket.on('error',()=>undefined);
      socket.write('HTTP/1.0 200 OK\r\n\r\n');
      socket.once('data',()=>{
        const pad='x'.repeat(9500);
        socket.end(`HTTP/1.1 200 OK\r\nX-Pad: ${pad}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      });
    });
    expect(await probeDestination(configuredNetwork('http','127.0.0.1',port,{username:'example',password:'fixture'}),'web.whatsapp.com',internal,1000))
      .toEqual({host:'web.whatsapp.com',latencyMs:expect.any(Number),httpStatus:200});
  });
  it('reports HPE_HEADER_OVERFLOW reason when destination headers exceed 32 KiB',async()=>{
    mockTlsPassthrough=true;
    server.on('connect',(_req,socket)=>{
      socket.on('error',()=>undefined);
      socket.write('HTTP/1.0 200 OK\r\n\r\n');
      socket.once('data',()=>{
        const pad='x'.repeat(34000);
        socket.end(`HTTP/1.1 200 OK\r\nX-Pad: ${pad}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      });
    });
    expect(await probeDestination(configuredNetwork('http','127.0.0.1',port,{username:'example',password:'fixture'}),'web.whatsapp.com',internal,1000))
      .toMatchObject({host:'web.whatsapp.com',code:'EGRESS',reason:'HPE_HEADER_OVERFLOW'});
  });
  it('reports forwarding separately after CONNECT refusal',async()=>{
    server.on('connect',(_req,socket)=>socket.end('HTTP/1.1 405 Method Not Allowed\r\n\r\n'));
    const result = await probeProxy(configuredNetwork('http','127.0.0.1',port),url,internal);
    expect(result).toMatchObject({ok:false,code:'HTTP_ONLY'});
    expect(forwards).toBe(1);
  });
  it('distinguishes a policy denial from HTTP-only support',async()=>{
    server.on('connect',(_req,socket)=>socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
    expect(await probeProxy(configuredNetwork('http','127.0.0.1',port),url,internal))
      .toMatchObject({ok:false,code:'RESTRICTED'});
    expect(forwards).toBe(0);
  });
  it('reports a tunnel timeout only after TCP connects',async()=>{
    server.on('connect',(_req,socket)=>socket.on('end',()=>socket.destroy()));
    const network=configuredNetwork('http','127.0.0.1',port,{username:'example',password:'fixture'});
    expect(await probeProxy(network,url,internal,250)).toMatchObject({ok:false,code:'TUNNEL_TIMEOUT'});
  });
  it('does not retry a credentialed request over HTTP',async()=>{
    server.on('connect',(_req,socket)=>socket.end('HTTP/1.1 407 Authentication Required\r\n\r\n'));
    const network = configuredNetwork('http','127.0.0.1',port,{username:'example',password:'fixture'});
    expect(await probeProxy(network,url,internal)).toMatchObject({ok:false,code:'AUTH'});
    expect(forwards).toBe(0);
  });
  it('does not permit loopback in public-only mode',async()=>{
    expect(await probeProxy(configuredNetwork('http','127.0.0.1',port),url,new Set())).toMatchObject({ok:false,code:'CONFIG'});
    expect(forwards).toBe(0);
  });
});
