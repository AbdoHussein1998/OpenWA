import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { ProxyOperation } from './entities/proxy-operation.entity';
import { Proxy } from './entities/proxy.entity';
import { ProxyReconfigurationJob } from './entities/proxy-reconfiguration-job.entity';
import { Session } from '../session/entities/session.entity';
import { ProxyOperationDetailResponseDto, ProxyOperationResponseDto, safeProxyErrorCode } from './dto/proxy-response.dto';
import { withProxyMutationTransaction, assertProxyMutationTransaction } from './proxy-allocation-lock';
import { proxyFailure } from './proxy-registry.service';

@Injectable()
export class ProxyOperationService {
  constructor(@InjectDataSource('data') private readonly source: DataSource) {}
  async get(id: string): Promise<ProxyOperationDetailResponseDto> {
    try { return await withProxyMutationTransaction(this.source, async manager => {
      const operation = await manager.getRepository(ProxyOperation).findOneBy({id});
      if (!operation) throw new NotFoundException({code:'PROXY_OPERATION_NOT_FOUND'});
      const jobs = await manager.getRepository(ProxyReconfigurationJob).findBy({operationId:id});
      return ProxyOperationDetailResponseDto.fromDetails(operation,jobs);
    }); } catch(error) { return proxyFailure(error); }
  }
}

export function hasUnfinishedProxyDeletion(manager: EntityManager, sessionId: string): Promise<boolean> {
  return manager.getRepository(ProxyReconfigurationJob).createQueryBuilder('job')
    .innerJoin(ProxyOperation,'operation','operation.id = job.operationId')
    .where('job.sessionId = :sessionId',{sessionId})
    .andWhere('operation.type = :type AND operation.status <> :status',{type:'PROXY_DELETE',status:'COMPLETED'})
    .getExists();
}

/** Record job progress and atomically finalize a deletion when its last proof commits. */
export async function refreshProxyOperation(manager: EntityManager,id: string) {
  assertProxyMutationTransaction(manager);
  const op = await manager.getRepository(ProxyOperation).findOneBy({id});
  if (!op) throw new Error('PROXY_OPERATION_NOT_FOUND');
  const jobs = await manager.getRepository(ProxyReconfigurationJob).findBy({operationId:id});
  const counts = ProxyOperationResponseDto.fromEntity(op,jobs);
  let status: ProxyOperation['status'] = counts.pendingCount ? 'PROCESSING' : counts.failedCount ? 'FAILED' :
    counts.supersededCount ? 'SUPERSEDED' : 'COMPLETED';
  let error = jobs.find(job=>job.status==='FAILED')?.lastErrorCode;
  if (op.type === 'PROXY_DELETE') {
    if (status === 'SUPERSEDED') {
      status = 'FAILED';
      error = 'RETIREMENT_UNVERIFIED';
    }
    if (status === 'COMPLETED' && op.status !== 'COMPLETED') {
      if (!op.proxyId || jobs.some(job => job.reason !== 'PROXY_DELETE' || job.action !== 'STOP_ONLY' ||
        !job.retirementRequired || !job.retirementVerifiedAt || !job.completedAt)) {
        throw new ConflictException({code:'RETIREMENT_UNVERIFIED'});
      }
      if (await manager.getRepository(Session).existsBy({assignedProxyId:op.proxyId})) {
        throw new ConflictException({code:'LIFECYCLE_BUSY'});
      }
      const removed = await manager.delete(Proxy,{id:op.proxyId,status:'DELETING'});
      if (removed.affected !== 1) throw new Error('PROXY_DELETE_FINALIZATION_FAILED');
    }
  }
  if ((await manager.update(ProxyOperation,{id},{status,lastErrorCode:safeProxyErrorCode(error),
    completedAt:status==='PROCESSING'?null:new Date()})).affected!==1) throw new Error('PROXY_OPERATION_WRITE_FAILED');
  if (op.status !== 'COMPLETED' && status === 'COMPLETED') {
    return { operationId: id, proxyId: op.proxyId ?? undefined,
      sessionId: jobs.length === 1 ? jobs[0].sessionId : undefined };
  }
}
