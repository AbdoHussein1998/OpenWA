import { recordProxyMetric } from '../../common/metrics/proxy-metrics';
import { createLogger } from '../../common/services/logger.service';
import { ConflictException, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, Not } from 'typeorm';
import { Proxy } from './entities/proxy.entity';
import { ProxyRegistryService, assertMutable, proxyFailure } from './proxy-registry.service';
import { ProxyPolicyError, readEgressUrl, readInternalAddresses, readProbePorts, readProbeTimeoutMs } from './proxy-configuration.policy';
import { diagnosticHosts, probeDestination, DestinationResult, probeProxy, ProbeResult } from './proxy-probe.transport';
import { withProxyMutationTransaction } from './proxy-allocation-lock';

/** Per-process bounded admission. Distributed edge limits remain a deployment requirement. */
export class ProxyProbeLimiter {
  private active = 0;
  private readonly running = new Set<string>();
  private readonly actors = new Map<string,{until:number;count:number}>();
  private readonly proxies = new Map<string,number>();
  acquire(actor: string,id: string,now = Date.now()): () => void {
    for (const [k,v] of this.actors) if (v.until <= now) this.actors.delete(k);
    for (const [k,v] of this.proxies) if (v <= now) this.proxies.delete(k);
    const current = this.actors.get(actor);
    if (!actor || this.active >= 4 || this.running.has(id) || (current?.count ?? 0) >= 5 || this.proxies.has(id) || this.actors.size >= 4096 || this.proxies.size >= 4096) {
      const until = Math.max(this.proxies.get(id) ?? 0, current && current.count>=5 ? current.until : 0);
      const retryAfterSeconds = Math.max(1,Math.ceil((until-now)/1000));
      throw new HttpException({code:'PROXY_TEST_RATE_LIMITED',retryAfterSeconds,message:'Proxy test limit reached'},HttpStatus.TOO_MANY_REQUESTS);
    }
    this.actors.set(actor,{until:current?.until ?? now+60_000,count:(current?.count ?? 0)+1}); this.proxies.set(id,now+3_000);
    this.active++; this.running.add(id); let released = false;
    return () => { if (!released) { released = true; this.active--; this.running.delete(id); } };
  }
}
@Injectable()
export class ProxyTestService {
  private readonly logger = createLogger('ProxyTestService');
  private readonly limiter = new ProxyProbeLimiter();
  constructor(@InjectDataSource('data') private readonly source: DataSource,private readonly registry: ProxyRegistryService,private readonly config: ConfigService) {}
  async test(id: string,actor: string): Promise<ProbeResult & {testedAt: Date;destinations?:DestinationResult[]}> {
    const release = this.limiter.acquire(actor,id);
    try {
      const url = readEgressUrl(this.config.get('PROXY_TEST_EGRESS_URL'));
      const internal = readInternalAddresses(this.config.get('PROXY_TEST_ALLOWED_INTERNAL_IPS'));
      // No database transaction during DNS or socket I/O. Revision captured before test.
      const proxy = await this.registry.load(this.source.manager,id,true); assertMutable(proxy);
      let result: ProbeResult;
      let destinations:DestinationResult[]=[];
      try {
        const ports = readProbePorts(this.config.get('PROXY_TEST_ALLOWED_PORTS'));
        if (ports !== 'public' && !ports.has(proxy.port)) {
          result = {ok:false,code:'PORT_BLOCKED',latencyMs:0};
        } else {
          // The transport checks every resolved address before connecting.
          const timeoutMs = readProbeTimeoutMs(this.config.get('PROXY_TEST_TIMEOUT_MS'));
          const network = this.registry.network(proxy);
          const allowed = ports === 'public' ? new Set<string>() : internal;
          const hosts = this.config.get('PROXY_TEST_DESTINATIONS_ENABLED') === 'true' ? diagnosticHosts : [];
          [result,destinations] = await Promise.all([
            probeProxy(network,url,allowed,timeoutMs),
            Promise.all(hosts.map(host=>probeDestination(network,host,allowed,timeoutMs))),
          ]);
        }
      }
      catch (error) { if (!(error instanceof ProxyPolicyError)) throw error; result = {ok:false,code:'CONFIG',latencyMs:0}; }
      if (!result.ok) {
        this.logger.warn('Proxy probe failed', {
          proxyId: id, proxyScheme: proxy.scheme, port: proxy.port, phase: 'exit',
          code: result.code, ...(result.reason ? { reason: result.reason } : {}), latencyMs: result.latencyMs,
        });
      }
      for (const destination of destinations) {
        if ('code' in destination) {
          this.logger.warn('Proxy destination probe failed', {
            proxyId: id, proxyScheme: proxy.scheme, port: proxy.port, phase: 'destination', host: destination.host,
            code: destination.code, ...(destination.reason ? { reason: destination.reason } : {}), latencyMs: destination.latencyMs,
          });
        }
      }
      const publicResult: ProbeResult = result.ok ? result : { ok: false, code: result.code, latencyMs: result.latencyMs };
      const publicDestinations: DestinationResult[] = destinations.map(d =>
        'code' in d ? { host: d.host, latencyMs: d.latencyMs, code: d.code } : d);
      const testedAt = new Date();
      await withProxyMutationTransaction(this.source,async manager => {
        const updated = await manager.update(Proxy,{id,configRevision:proxy.configRevision,status:Not('DELETING')},{lastTestStatus:publicResult.ok ? 'SUCCEEDED' : publicResult.code,
          lastTestAt:testedAt,lastExitIp:publicResult.ok ? publicResult.ip : null,lastLatencyMs:publicResult.latencyMs});
        if (updated.affected !== 1) throw new ConflictException({code:'PROXY_TEST_STALE',message:'Proxy changed during test; result discarded'});
      });
      recordProxyMetric(publicResult.ok ? 'probe_succeeded' : 'probe_failed');
      this.registry.rememberDiagnostics(id,testedAt,publicDestinations);
      return {...publicResult,testedAt,...(publicDestinations.length ? {destinations:publicDestinations} : {})};
    } catch (error) { return proxyFailure(error); } finally { release(); }
  }
}
