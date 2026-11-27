import { Injectable } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/entities/audit-log.entity';
import type { ApiKey } from '../auth/entities/api-key.entity';
import { safeProxyErrorCode } from './dto/proxy-response.dto';

const ACTIONS = { created: AuditAction.PROXY_CREATED, updated: AuditAction.PROXY_UPDATED,
  tested: AuditAction.PROXY_TESTED, deployed: AuditAction.PROXY_DEPLOYED,
  accepted: AuditAction.PROXY_OPERATION_ACCEPTED, completed: AuditAction.PROXY_OPERATION_COMPLETED,
  retried: AuditAction.PROXY_OPERATION_RETRIED, failed: AuditAction.PROXY_OPERATION_FAILED } as const;

@Injectable()
export class ProxyAuditService {
  constructor(private readonly audit: AuditService) {}

  /** Call after DB commit, or after verified reconciliation for completed. No arbitrary metadata. */
  async record(event: keyof typeof ACTIONS, actor: ApiKey | undefined, ids: {
    proxyId?: string; operationId?: string; sessionId?: string; errorCode?: string;
  }): Promise<void> {
    const safeId = (value: string | undefined) => value && isUUID(value) ? value : undefined;
    const action = ACTIONS[event];
    if (!action) throw new Error('INVALID_PROXY_AUDIT_EVENT');
    const context = { apiKey: actor, sessionId: safeId(ids.sessionId), metadata: {
      proxyId: safeId(ids.proxyId), operationId: safeId(ids.operationId),
      errorCode: safeProxyErrorCode(ids.errorCode),
    } };
    if (event === 'failed') await this.audit.logWarn(action, context);
    else await this.audit.logInfo(action, context);
  }
}
