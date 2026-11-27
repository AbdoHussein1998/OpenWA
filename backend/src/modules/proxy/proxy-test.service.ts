import { recordProxyMetric } from '../../common/metrics/proxy-metrics';
import { ConflictException, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, Not } from 'typeorm';
import { Proxy } from './entities/proxy.entity';
import { ProxyRegistryService, assertMutable, proxyFailure } from './proxy-registry.service';
import { ProxyPolicyError, readEgressUrl, readInternalAddresses, readProbePorts } from './proxy-configuration.policy';
import { probeProxy, ProbeResult } from './proxy-probe.transport';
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
      throw new HttpException({code:'PROXY_TEST_RATE_LIMITED',message:'Proxy test limit reached'},HttpStatus.TOO_MANY_REQUESTS);
    }
    this.actors.set(actor,{until:current?.until ?? now+60_000,count:(current?.count ?? 0)+1}); this.proxies.set(id,now+15_000);
    this.active++; this.running.add(id); let released = false;
    return () => { if (!released) { released = true; this.active--; this.running.delete(id); } };
  }
}
@Injectable()
export class ProxyTestService {
  private readonly limiter = new ProxyProbeLimiter();
  constructor(@InjectDataSource('data') private readonly source: DataSource,private readonly registry: ProxyRegistryService,private readonly config: ConfigService) {}
  async test(id: string,actor: string): Promise<ProbeResult & {testedAt: Date}> {
    const release = this.limiter.acquire(actor,id);
    try {
      const url = readEgressUrl(this.config.get('PROXY_TEST_EGRESS_URL'));
      const internal = readInternalAddresses(this.config.get('PROXY_TEST_ALLOWED_INTERNAL_IPS'));
      // No database transaction during DNS or socket I/O. Revision captured before test.
      const proxy = await this.registry.load(this.source.manager,id,true); assertMutable(proxy);
      let result: ProbeResult;
      try {
        if (!readProbePorts(this.config.get('PROXY_TEST_ALLOWED_PORTS')).has(proxy.port)) throw new ProxyPolicyError('CONFIG');
        result = await probeProxy(this.registry.network(proxy),url,internal);
      }
      catch (error) { if (!(error instanceof ProxyPolicyError)) throw error; result = {ok:false,code:'CONFIG',latencyMs:0}; }
      const testedAt = new Date();
      await withProxyMutationTransaction(this.source,async manager => {
        const updated = await manager.update(Proxy,{id,configRevision:proxy.configRevision,status:Not('DELETING')},{lastTestStatus:result.ok ? 'SUCCEEDED' : result.code,
          lastTestAt:testedAt,lastExitIp:result.ok ? result.ip : null,lastLatencyMs:result.latencyMs});
        if (updated.affected !== 1) throw new ConflictException({code:'PROXY_TEST_STALE',message:'Proxy changed during test; result discarded'});
      });
      recordProxyMetric(result.ok ? 'probe_succeeded' : 'probe_failed');
      return {...result,testedAt};
    } catch (error) { return proxyFailure(error); } finally { release(); }
  }
}
