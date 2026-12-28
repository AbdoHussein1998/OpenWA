import { randomUUID } from 'node:crypto';
import { SessionService } from './session.service';
import { SessionStatus } from './entities/session.entity';

describe('explicit saved-session reconnect', () => {
  const id = randomUUID();
  const command = {requestId:randomUUID(),revision:'review',reconnect:true as const};
  function fixture(generation = 3) {
    const review = {result:'RECOVERED',canReconnect:true,generation:3,proxyVersion:0,stopped:true};
    const ownership = {
      reviewRecovery:jest.fn().mockResolvedValueOnce(review).mockResolvedValue({...review,replayed:true}),
      claimForStart:jest.fn().mockResolvedValue({claimed:true}),
      nodeId:'fixture', strictMode:true, owns:()=>true, release:jest.fn(),
    };
    const lifecycle = {
      isEngineActive:()=>false, isProxyLifecycleBusy:()=>false, hasRuntimeAttemptLedger:()=>true,
      prepareUserStart:jest.fn(), start:jest.fn().mockResolvedValue({status:SessionStatus.INITIALIZING}),
    };
    const sessionRepository = {findOneBy:jest.fn().mockResolvedValue({id,nodeId:ownership.nodeId,
      status:SessionStatus.DISCONNECTED, lifecycleIntent:'STOP', proxyConfigVersion:0, lifecycleGeneration:generation})};
    const service: SessionService = Object.assign(Object.create(SessionService.prototype), {
      ownership, engineLifecycle:lifecycle, sessionRepository,
      pendingStartAdmissions:new Map(), proxyLifecycleCommands:new Set(),
      scheduleRestore:jest.fn(),logger:{event:jest.fn()},
    });
    return {service,lifecycle,ownership};
  }
  it('starts once without scheduling boot restoration and keeps replay read-only', async () => {
    const {service,lifecycle}=fixture();
    expect(await service.reviewRecovery(id,'admin',command)).toMatchObject({started:true,status:'initializing'});
    expect(await service.reviewRecovery(id,'admin',command)).toMatchObject({replayed:true});
    expect(lifecycle.prepareUserStart).toHaveBeenCalledTimes(1);
    expect(lifecycle.start).toHaveBeenCalledTimes(1);
    expect(lifecycle.start).toHaveBeenCalledWith(id,'SAVED_RECONNECT');
    expect(service.scheduleRestore).not.toHaveBeenCalled();
  });
  it('leaves a newer stop alone after review and releases the unused claim', async () => {
    const {service,lifecycle,ownership}=fixture(4);
    await expect(service.reviewRecovery(id,'admin',command)).rejects.toMatchObject({response:{code:'RECOVERY_STATE_CHANGED'}});
    expect(lifecycle.prepareUserStart).not.toHaveBeenCalled();
    expect(lifecycle.start).not.toHaveBeenCalled();
    expect(ownership.release).toHaveBeenCalledWith(id);
  });
});
