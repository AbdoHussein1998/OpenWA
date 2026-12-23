import { isIP } from 'node:net';
import { ApiProperty } from '@nestjs/swagger';
import type { Proxy } from '../entities/proxy.entity';
import type { ProxyOperation } from '../entities/proxy-operation.entity';
import type { ProxyReconfigurationJob } from '../entities/proxy-reconfiguration-job.entity';
import { PROXY_JOB_STATES, PROXY_OPERATION_STATES, PROXY_STATES } from '../domain/proxy-policy';
import { NETWORK_PROXY_PROTOCOLS } from '../../../engine/network/effective-network-config';

// Only these internally generated codes can cross a public boundary. Never echo exceptions.
export const SAFE_PROXY_ERROR_CODES = ['PORT_BLOCKED','HTTP_ONLY','TUNNEL_TIMEOUT','TUNNEL_REFUSED','RESTRICTED','EGRESS_DENIED','CERTIFICATE','PROXY_CERTIFICATE','OFFLINE','CONNECT_TIMEOUT','TLS_TIMEOUT','EGRESS_TIMEOUT','PROXY_TLS_TIMEOUT','PROXY_TLS','DESTINATION_TLS','PROXY_TEST_REQUIRED', 'PROXY_NOT_FOUND', 'PROXY_FULL', 'CAPACITY_BELOW_ASSIGNED', 'PROXY_DELETING', 'LIFECYCLE_BUSY', 'PROXY_CONFIGURATION_INVALID', 'PROXY_PROTOCOL_UNSUPPORTED', 'PROXY_AUTHENTICATION_UNSUPPORTED', 'PROXY_ROUTING_UNSUPPORTED', 'PROXY_ELIGIBILITY_UNCERTAIN', 'PROXY_SECRET_UNAVAILABLE', 'RETIREMENT_UNVERIFIED', 'PROXY_RESTART_FENCED', 'PROXY_JOB_LEASE_LOST', 'PROXY_RETRY_REQUESTED', 'PROXY_RETRY_LIMIT', 'PROXY_RETRY_NOT_AVAILABLE', 'PROXY_STORAGE_UNAVAILABLE', 'PROXY_ROUTE_STATE_INVALID', 'PROXY_GENERATION_INVALID', 'PROXY_IDEMPOTENCY_CONFLICT', 'PROXY_TEST_FAILED', 'DNS', 'CONNECT', 'AUTH', 'TLS', 'EGRESS', 'TIMEOUT', 'CONFIG', 'UNKNOWN_PROXY_ERROR'] as const;
export function safeProxyErrorCode(code: unknown): string | null {
  if (code === null || code === undefined) return null;
  return SAFE_PROXY_ERROR_CODES.includes(code as typeof SAFE_PROXY_ERROR_CODES[number]) ? code as string : 'UNKNOWN_PROXY_ERROR';
}

export class ProxyResponseDto {
  @ApiProperty({required:false}) testCurrent?: boolean;
  @ApiProperty({required:false}) connectionCurrent?: boolean;
  destinations?: import('../proxy-probe.transport').DestinationResult[];
  @ApiProperty({required:false,enum:['unknown','unsupported','verified']}) engineEligibility?: 'unknown'|'unsupported'|'verified';
  @ApiProperty({required:false,type:String,nullable:true}) deferredReason?: string|null;
  @ApiProperty() id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ enum: [...NETWORK_PROXY_PROTOCOLS] }) scheme!: Proxy['scheme'];
  @ApiProperty() host!: string;
  @ApiProperty() port!: number;
  @ApiProperty() authenticationConfigured!: boolean;
  @ApiProperty({ enum: [...PROXY_STATES] }) status!: Proxy['status'];
  @ApiProperty({ type: Number, nullable: true }) capacity!: number | null;
  @ApiProperty() assignedCount!: number;
  @ApiProperty({ type: Number, nullable: true }) freeCount!: number | null;
  @ApiProperty({ type: String, nullable: true }) lastTestStatus!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) lastTestAt!: Date | null;
  @ApiProperty({ type: String, nullable: true }) lastExitIp!: string | null;
  @ApiProperty({ type: Number, nullable: true }) lastLatencyMs!: number | null;
  @ApiProperty() secretRequired!: boolean;

  static fromEntity(proxy: Proxy, assignedCount: number): ProxyResponseDto {
    if (!Number.isSafeInteger(assignedCount) || assignedCount < 0) throw new Error('INVALID_PROXY_ASSIGNMENT_COUNT');
    return {
      id: proxy.id, name: proxy.name, scheme: proxy.scheme, host: proxy.host, port: proxy.port,
      authenticationConfigured: proxy.authMethod === 'username-password',
      status: proxy.status, capacity: proxy.capacity, assignedCount,
      freeCount: proxy.capacity === null ? null : Math.max(0, proxy.capacity - assignedCount),
      lastTestStatus: proxy.lastTestStatus === 'SUCCEEDED' || proxy.lastTestStatus === 'FAILED' ? proxy.lastTestStatus : safeProxyErrorCode(proxy.lastTestStatus),
      lastTestAt: proxy.lastTestAt, lastExitIp: proxy.lastExitIp && isIP(proxy.lastExitIp) ? proxy.lastExitIp : null, lastLatencyMs: proxy.lastLatencyMs,
      secretRequired: proxy.secretRequired,
    };
  }
}

/** Synchronous deployment/capacity result; no reconciliation operation is created. */
export class ProxyDeploymentResponseDto extends ProxyResponseDto {
  @ApiProperty({ enum: [0] }) affectedCount!: 0;

  static fromDeployment(proxy: Proxy, assignedCount: number): ProxyDeploymentResponseDto {
    return { ...ProxyResponseDto.fromEntity(proxy, assignedCount), affectedCount: 0 };
  }
}

export class ProxyOperationResponseDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: [...PROXY_OPERATION_STATES] }) status!: ProxyOperation['status'];
  @ApiProperty() affectedCount!: number;
  @ApiProperty() succeededCount!: number;
  @ApiProperty() failedCount!: number;
  @ApiProperty() pendingCount!: number;
  @ApiProperty() supersededCount!: number;
  @ApiProperty({ type: String, nullable: true }) lastErrorCode!: string | null;

  /** Caller must load the complete job set in a consistent read. */
  static fromEntity(operation: ProxyOperation, jobs: readonly Pick<ProxyReconfigurationJob, 'operationId' | 'status'>[]): ProxyOperationResponseDto {
    if (jobs.some(job => job.operationId !== operation.id || !PROXY_JOB_STATES.includes(job.status)) || jobs.length !== operation.affectedCount) throw new Error('PROXY_OPERATION_JOB_MISMATCH');
    return { id: operation.id, status: operation.status, affectedCount: operation.affectedCount,
      succeededCount: jobs.filter(job => job.status === 'SUCCEEDED').length,
      failedCount: jobs.filter(job => job.status === 'FAILED').length,
      pendingCount: jobs.filter(job => job.status === 'PENDING' || job.status === 'RUNNING').length,
      supersededCount: jobs.filter(job => job.status === 'SUPERSEDED').length,
      lastErrorCode: safeProxyErrorCode(operation.lastErrorCode) };
  }
}

export class ProxyDeletionAcceptedDto {
  @ApiProperty({ format: 'uuid' }) operationId!: string;
  @ApiProperty() affectedCount!: number;
  @ApiProperty({ enum: ['accepted'] }) status!: 'accepted';
}

export class ProxyOperationSessionDto {
  @ApiProperty() sessionId!: string;
  @ApiProperty({ enum: [...PROXY_JOB_STATES] }) status!: ProxyReconfigurationJob['status'];
  @ApiProperty({ type: String, nullable: true }) lastErrorCode!: string | null;
  @ApiProperty() retirementPending!: boolean;
  @ApiProperty() attempts!: number;
}
export class ProxyOperationDetailResponseDto extends ProxyOperationResponseDto {
  @ApiProperty({ type: [ProxyOperationSessionDto] }) sessions!: ProxyOperationSessionDto[];
  static fromDetails(operation: ProxyOperation,jobs: readonly ProxyReconfigurationJob[]): ProxyOperationDetailResponseDto {
    return {...ProxyOperationResponseDto.fromEntity(operation,jobs),sessions:[...jobs].sort((a,b)=>a.sessionId.localeCompare(b.sessionId)).map(job=>({
      sessionId:job.sessionId,status:job.status,lastErrorCode:safeProxyErrorCode(job.lastErrorCode),attempts:job.attempts,
      retirementPending:(job.retirementRequired || job.action==='STOP_ONLY') && !job.retirementVerifiedAt,
    }))};
  }
}
