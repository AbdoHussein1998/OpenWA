import { RecoveryAudit } from './session-recovery-audit.service';
import { AuditAction } from '../audit/entities/audit-log.entity';

it('retries failed audit delivery using the same operation without exposing evidence', async () => {
  const row = {requestId:'operation',actor:'admin',sessionId:'fixture',result:'RECOVERED',evidence:'private'};
  const repo = {find:jest.fn().mockResolvedValue([row]), update:jest.fn()};
  const audit = {logInfo:jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({id:'logged'})};
  const projection = new RecoveryAudit({getRepository:()=>repo} as never, audit as never);
  await projection.flush();
  expect(repo.update).not.toHaveBeenCalled();
  await projection.flush();
  expect(repo.update).toHaveBeenCalledWith('operation',{audited:1});
  expect(audit.logInfo).toHaveBeenCalledTimes(2);
  expect(audit.logInfo).toHaveBeenCalledWith(AuditAction.SESSION_RECOVERED,{
    sessionId:'fixture',metadata:{operationId:'operation',actorId:'admin',outcome:'RECOVERED'},
  });
});
