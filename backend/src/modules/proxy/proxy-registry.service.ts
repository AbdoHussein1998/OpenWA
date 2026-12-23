import { ProxyAllocationContextService, type ProxyAllocationContext } from './proxy-allocation-context.service';
import type { DestinationResult } from './proxy-probe.transport';
import { recentProxyTest, recentProxyConnection } from './proxy-test-policy';
import { Optional, BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException, HttpException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import type { ProxyNetworkConfig } from '../../engine/network/effective-network-config';
import { SessionRuntimeAttempt } from './entities/session-runtime-attempt.entity';
import { Session } from '../session/entities/session.entity';
import { CreateProxyDto, UpdateProxyDto, validProxySecretIntent } from './dto/proxy-request.dto';
import { ProxyResponseDto } from './dto/proxy-response.dto';
import { Proxy } from './entities/proxy.entity';
import { withProxyMutationTransaction } from './proxy-allocation-lock';
import { configuredNetwork, ProxyPolicyError } from './proxy-configuration.policy';
import { ProxySecretService } from './proxy-secret.service';

export function proxyFailure(error: unknown): never {
  if (error instanceof HttpException) throw error;
  if (error instanceof ProxyPolicyError && error.code === 'CONFIG') throw new BadRequestException({code:'PROXY_CONFIGURATION_INVALID',message:'Invalid proxy configuration'});
  if (error instanceof ProxyPolicyError && error.code === 'PROXY_SECRET_UNAVAILABLE') throw new ServiceUnavailableException({code:error.code,message:'Proxy credentials unavailable'});
  throw new ServiceUnavailableException({code:'PROXY_STORAGE_UNAVAILABLE',message:'Proxy operation could not be completed'});
}
export function assertMutable(proxy: Proxy): void {
  if (proxy.status === 'DELETING') throw new ConflictException({code:'PROXY_DELETING',message:'Proxy is being deleted'});
}
function name(value: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 100 || /[\x00-\x1f\x7f]/.test(value)) throw new ProxyPolicyError('CONFIG');
  return value.trim();
}
@Injectable()
export class ProxyRegistryService {
  constructor(@InjectDataSource('data') private readonly source: DataSource, private readonly secrets: ProxySecretService,
    @Optional() private readonly contexts?: ProxyAllocationContextService) {}
  async load(manager: EntityManager, id: string, secret = false): Promise<Proxy> {
    const query = manager.getRepository(Proxy).createQueryBuilder('proxy').where('proxy.id = :id',{id});
    if (secret) query.addSelect('proxy.secretEncrypted');
    const proxy = await query.getOne();
    if (!proxy) throw new NotFoundException({code:'PROXY_NOT_FOUND',message:'Proxy not found'});
    return proxy;
  }
  async count(manager: EntityManager,id: string): Promise<number> {
    return manager.getRepository(Session).countBy({assignedProxyId:id});
  }
  network(proxy: Proxy): ProxyNetworkConfig {
    if (proxy.secretRequired || (proxy.authMethod === 'username-password' && !proxy.secretEncrypted) ||
      (proxy.authMethod === 'none' && proxy.secretEncrypted) || !['none','username-password'].includes(proxy.authMethod)) throw new ProxyPolicyError('PROXY_SECRET_UNAVAILABLE');
    return configuredNetwork(proxy.scheme,proxy.host,proxy.port,proxy.authMethod === 'username-password' ? this.secrets.decrypt(proxy.id,proxy.secretEncrypted!) : undefined);
  }
  // Supplemental observations are display-only. The persisted primary probe decides eligibility.
  private readonly diagnostics = new Map<string,{at:number;destinations:DestinationResult[]}>();
  rememberDiagnostics(id:string, at:Date, destinations:DestinationResult[]):void {
    this.diagnostics.delete(id);
    if (!destinations.length) return;
    if (this.diagnostics.size >= 512) this.diagnostics.delete(this.diagnostics.keys().next().value!);
    this.diagnostics.set(id,{at:at.getTime(),destinations});
  }
  async list(): Promise<ProxyResponseDto[]> {
    try {
      const { raw, entities } = await this.source.getRepository(Proxy).createQueryBuilder('proxy')
        .addSelect('proxy.secretEncrypted')
        .addSelect(q => q.select('COUNT(*)').from(Session,'session').where('session.assignedProxyId = proxy.id'),'assigned_count')
        .orderBy('proxy.id','ASC').getRawAndEntities();
      const counts = new Map<string, number>(raw.map(row => [String(row.proxy_id),Number(row.assigned_count)]));
      let context: ProxyAllocationContext | undefined;
      try { context = this.contexts?.capture(); } catch { /* inventory remains readable */ }
      return entities.map(proxy => {
        const dto = ProxyResponseDto.fromEntity(proxy,counts.get(proxy.id)!);
        dto.testCurrent = recentProxyTest(proxy);
        dto.connectionCurrent = recentProxyConnection(proxy);
        const details = this.diagnostics.get(proxy.id);
        if (details && details.at === proxy.lastTestAt?.getTime()) dto.destinations = details.destinations;
        dto.engineEligibility = 'unknown';
        try { if (context && dto.testCurrent) dto.engineEligibility = context.support(this.network(proxy)); }
        catch { /* credentials or engine unavailable */ }
        dto.deferredReason = proxy.status === 'DELETING' ? 'PROXY_DELETING' :
          proxy.secretRequired ? 'PROXY_SECRET_UNAVAILABLE' : !dto.testCurrent ? 'PROXY_TEST_REQUIRED' :
          dto.engineEligibility === 'unsupported' ? 'PROXY_ROUTING_UNSUPPORTED' :
          dto.engineEligibility !== 'verified' ? 'PROXY_ELIGIBILITY_UNCERTAIN' :
          dto.freeCount === 0 ? 'PROXY_FULL' : null;
        return dto;
      });
    } catch (error) { return proxyFailure(error); }
  }
  /** Admin-only projection: no raw route, credential, owner or session metadata. */
  async listAssignments(): Promise<{sessionId:string;proxyId:string;runtimeActive?:boolean}[]> {
    try {
      const query = this.source.getRepository(Session).createQueryBuilder('session')
        .select('session.id','sessionId').addSelect('session.assignedProxyId','proxyId')
        .where('session.assignedProxyId IS NOT NULL').orderBy('session.id','ASC');
      if (process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED !== 'true') {
        return await query.getRawMany<{sessionId:string;proxyId:string}>();
      }
      // Match the current generation and owner in one snapshot. This is ledger
      // state only, never evidence of the network path or WhatsApp readiness.
      const rows = await query.leftJoin(SessionRuntimeAttempt,'attempt',
        'attempt.sessionId = session.id AND attempt.state = :active AND attempt.retiredAt IS NULL ' +
        'AND attempt.ownerId = session.nodeId AND attempt.lifecycleGeneration = session.lifecycleGeneration ' +
        'AND attempt.proxyConfigVersion = session.proxyConfigVersion AND session.lifecycleIntent = :run',
        {active:'ACTIVE',run:'RUN'})
        .addSelect('attempt.id','attemptId').addSelect('session.leaseExpiresAt','expires')
        .getRawMany<{sessionId:string;proxyId:string;attemptId:string|null;expires:Date|string|null}>();
      const now = Date.now();
      return rows.map(({sessionId,proxyId,attemptId,expires}) => ({
        sessionId,proxyId,runtimeActive:!!attemptId && !!expires && new Date(expires).getTime() > now,
      }));
    } catch(error) { return proxyFailure(error); }
  }
  async create(input: CreateProxyDto): Promise<ProxyResponseDto> {
    try {
      if (!['none','username-password'].includes(input.authMethod) || !validProxySecretIntent(input.authMethod,input.username,input.password)) throw new ProxyPolicyError('CONFIG');
      const network = configuredNetwork(input.scheme,input.host,input.port,input.authMethod === 'username-password' ? {username:input.username!,password:input.password!} : undefined);
      const id = randomUUID();
      const secretEncrypted = network.authentication ? this.secrets.encrypt(id,network.authentication) : null;
      return await withProxyMutationTransaction(this.source,async manager => {
        const proxy = manager.create(Proxy,{id,name:name(input.name),scheme:network.protocol,host:network.host,port:network.port,
          authMethod:input.authMethod,secretEncrypted,secretRequired:false,status:'SAVED',capacity:null,deployedAt:null,configRevision:0,
          lastTestStatus:null,lastTestAt:null,lastExitIp:null,lastLatencyMs:null});
        return ProxyResponseDto.fromEntity(await manager.save(Proxy,proxy),0);
      });
    } catch (error) { return proxyFailure(error); }
  }
  async update(id: string,input: UpdateProxyDto): Promise<ProxyResponseDto> {
    try {
      if (!validProxySecretIntent(input.secretAction,input.username,input.password)) throw new ProxyPolicyError('CONFIG');
      return await withProxyMutationTransaction(this.source,async manager => {
        const proxy = await this.load(manager,id,true); assertMutable(proxy);
        const used = await this.count(manager,id);
        const {routeChanged,patch} = this.planUpdate(proxy,input,used===0);
        if (!routeChanged && patch.name === proxy.name) return ProxyResponseDto.fromEntity(proxy,used);
        await manager.update(Proxy,id,patch);
        return ProxyResponseDto.fromEntity({...proxy,...patch},used);
      });
    } catch (error) { return proxyFailure(error); }
  }
  /** Shared configuration planner: encryption and validation only, no DB writes. */
  planUpdate(proxy: Proxy,input: UpdateProxyDto,allowRouteChange=true): {routeChanged:boolean;patch:Partial<Proxy>} {
    if (!validProxySecretIntent(input.secretAction,input.username,input.password)) throw new ProxyPolicyError('CONFIG');
    const nextName = input.name === undefined ? proxy.name : name(input.name);
    const endpoint = configuredNetwork(input.scheme ?? proxy.scheme,input.host ?? proxy.host,input.port ?? proxy.port);
    const action = input.secretAction ?? 'retain';
    const routeChanged = endpoint.protocol !== proxy.scheme || endpoint.host !== proxy.host || endpoint.port !== proxy.port || action === 'replace' || (action === 'remove' && (proxy.authMethod !== 'none' || proxy.secretRequired || !!proxy.secretEncrypted));
    if (routeChanged && !allowRouteChange) throw new ConflictException({code:'RECONCILIATION_NOT_ENABLED',message:'Assigned proxy routes cannot be edited in this release'});
    if (!routeChanged) return {routeChanged:false,patch:{name:nextName}};
    if (proxy.configRevision >= 2147483647) throw new ConflictException({code:'PROXY_CONFIGURATION_INVALID',message:'Proxy revision exhausted'});
    const auth = action === 'replace' ? {username:input.username!,password:input.password!} : action === 'remove' ? undefined : this.network(proxy).authentication;
    configuredNetwork(endpoint.protocol,endpoint.host,endpoint.port,auth);
    const patch: Partial<Proxy> = {name:nextName,scheme:endpoint.protocol,host:endpoint.host,port:endpoint.port,
      authMethod:auth ? 'username-password' : 'none',secretRequired:false,
      secretEncrypted:action === 'retain' ? proxy.secretEncrypted : auth ? this.secrets.encrypt(proxy.id,auth) : null,
      configRevision:proxy.configRevision+1,lastTestStatus:null,lastTestAt:null,lastExitIp:null,lastLatencyMs:null};
    return {routeChanged:true,patch};
  }
  /** Small explicit-ID rotation batch, atomic, no routing revision changes. Operator wiring deferred. */
  async rotateSecrets(ids: readonly string[]): Promise<number> {
    if (!ids.length || ids.length > 100 || new Set(ids).size !== ids.length) throw new BadRequestException('PROXY_ROTATION_BATCH_INVALID');
    try { return await withProxyMutationTransaction(this.source,async manager => {
      let count = 0;
      for (const id of [...ids].sort()) {
        const proxy = await this.load(manager,id,true); assertMutable(proxy);
        if (proxy.authMethod === 'none' && !proxy.secretRequired && !proxy.secretEncrypted) continue;
        this.network(proxy);
        await manager.update(Proxy,id,{secretEncrypted:this.secrets.reencrypt(id,proxy.secretEncrypted!)}); count++;
      }
      return count;
    }); } catch (error) { return proxyFailure(error); }
  }
}
