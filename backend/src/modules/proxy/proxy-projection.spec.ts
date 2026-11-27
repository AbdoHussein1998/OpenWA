import { Session } from '../session/entities/session.entity';
import { SessionResponseDto } from '../session/dto/session-response.dto';
import { sessionCreatedHookPayload } from './domain/session-proxy-projection';
import { Proxy } from './entities/proxy.entity';
import { ProxyOperation } from './entities/proxy-operation.entity';
import { ProxyResponseDto, ProxyOperationResponseDto } from './dto/proxy-response.dto';
import { ProxyAuditService } from './proxy-audit.service';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/entities/audit-log.entity';

const secret = 'write-only-fixture';
const id = '0a941dac-a965-45e7-b318-74ae8be134f0';
describe('proxy public boundaries', () => {
  it.each([
    [{ assignedProxyId: id, proxyUrl: null }, { assigned: true, source: 'managed' }],
    [{ assignedProxyId: null, proxyUrl: `http://u:${secret}@proxy.example` }, { assigned: true, source: 'legacy' }],
    [{ assignedProxyId: null, proxyUrl: null, legacyProxySecretRequired: true }, { assigned: true, source: 'legacy' }],
    [{ assignedProxyId: null, proxyUrl: '' }, { assigned: true, source: 'legacy' }],
    [{ assignedProxyId: null, proxyUrl: null }, { assigned: false, source: 'direct' }],
  ])('maps persisted assignment without exposing internal state', (fields, expected) => {
    const session = { id, config: { secret }, ownerTeamLeaderId: id, lifecycleGeneration: 42, ...fields } as Session;
    for (const dto of [SessionResponseDto.fromEntity(session, false), sessionCreatedHookPayload(session)]) {
      expect(dto.proxy).toEqual(expected);
      expect(JSON.stringify(dto)).not.toContain(secret);
      for (const field of ['proxyUrl', 'proxyType', 'config', 'ownerTeamLeaderId', 'assignedProxyId', 'lifecycleGeneration']) {
        expect(dto).not.toHaveProperty(field);
      }
    }
  });

  it('never serializes encrypted credentials or corrupt test results', () => {
    const proxy = { id, name: 'fixture', scheme: 'http', host: 'proxy.example', port: 8080, authMethod: 'username-password',
      capacity: 3, status: 'DEPLOYED', secretEncrypted: secret, lastTestStatus: secret, lastExitIp: secret } as Proxy;
    const response = ProxyResponseDto.fromEntity(proxy, 1);
    expect(response).toMatchObject({ assignedCount: 1, freeCount: 2, authenticationConfigured: true, lastTestStatus: 'UNKNOWN_PROXY_ERROR', lastExitIp: null });
    expect(JSON.stringify(response)).not.toContain(secret);
  });

  it('projects durable counts rather than credentials or lease tokens', () => {
    const operation = { id, status: 'PROCESSING', affectedCount: 3, lastErrorCode: secret } as ProxyOperation;
    const response = ProxyOperationResponseDto.fromEntity(operation, [
      { operationId: id, status: 'SUCCEEDED' }, { operationId: id, status: 'RUNNING' }, { operationId: id, status: 'FAILED' },
    ]);
    expect(response).toMatchObject({ succeededCount: 1, pendingCount: 1, failedCount: 1, lastErrorCode: 'UNKNOWN_PROXY_ERROR' });
    expect(JSON.stringify(response)).not.toContain(secret);
    expect(() => ProxyOperationResponseDto.fromEntity(operation, [])).toThrow('PROXY_OPERATION_JOB_MISMATCH');
  });

  it('audits acceptance and completion separately and discards arbitrary errors/IDs', async () => {
    const logInfo = jest.fn().mockResolvedValue(null);
    const audit = new ProxyAuditService({ logInfo } as unknown as AuditService);
    await audit.record('accepted', undefined, { proxyId: id, errorCode: secret, sessionId: secret });
    await audit.record('completed', undefined, { proxyId: id });
    expect(logInfo.mock.calls.map(call => call[0])).toEqual([AuditAction.PROXY_OPERATION_ACCEPTED, AuditAction.PROXY_OPERATION_COMPLETED]);
    expect(JSON.stringify(logInfo.mock.calls)).not.toContain(secret);
  });
});
