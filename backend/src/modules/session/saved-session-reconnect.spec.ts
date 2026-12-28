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

describe('runtimeStates in local-single-node mode', () => {
  const prevOwner = 'runtime:' + randomUUID();
  const currentOwner = 'runtime:' + randomUUID();
  const row = (overrides: Record<string, unknown> = {}) => ({
    id: randomUUID(),
    nodeId: prevOwner,
    nodeUrl: null,
    leaseExpiresAt: new Date(Date.now() + 50_000),
    status: SessionStatus.READY,
    ...overrides,
  });

  function makeService(opts: { openIds?: string[]; blockedIds?: string[] } = {}) {
    const dataSource = {
      getRepository: (entity: { name?: string }) => ({
        find: jest.fn().mockImplementation(() => {
          if (entity.name === 'SessionRuntimeAttempt') {
            return Promise.resolve((opts.openIds ?? []).map(sessionId => ({ sessionId })));
          }
          return Promise.resolve((opts.blockedIds ?? []).map(sessionId => ({ sessionId })));
        }),
      }),
    };
    return Object.assign(Object.create(SessionService.prototype), {
      ownership: { strictMode: true, nodeId: currentOwner, owns: () => false },
      engineRegistry: new Map(),
      dataSource,
    }) as SessionService;
  }

  it('classifies an unexpired prior runtime lease as required immediately in local-single-node mode', async () => {
    const prev = {
      SESSION_RECOVERY_MODE: process.env.SESSION_RECOVERY_MODE,
      NODE_URL: process.env.NODE_URL,
      BROWSER_PACKAGE_CLUSTER_MODE: process.env.BROWSER_PACKAGE_CLUSTER_MODE,
    };
    process.env.SESSION_RECOVERY_MODE = 'local-single-node';
    delete process.env.NODE_URL;
    delete process.env.BROWSER_PACKAGE_CLUSTER_MODE;
    try {
      const a = row();
      const b = row();
      const c = row({ nodeId: currentOwner });
      const d = row({ nodeUrl: 'http://peer.internal' });
      const states = await makeService({ blockedIds: [b.id] }).runtimeStates([a, b, c, d] as never[]);
      expect(states.get(a.id)).toBe('required');
      expect(states.get(b.id)).toBe('waiting');
      expect(states.get(c.id)).toBe('waiting');
      expect(states.get(d.id)).toBe('remote');

      process.env.NODE_URL = 'http://peer.internal';
      const clustered = await makeService().runtimeStates([a] as never[]);
      expect(clustered.get(a.id)).toBe('remote');
    } finally {
      if (prev.SESSION_RECOVERY_MODE === undefined) delete process.env.SESSION_RECOVERY_MODE;
      else process.env.SESSION_RECOVERY_MODE = prev.SESSION_RECOVERY_MODE;
      if (prev.NODE_URL === undefined) delete process.env.NODE_URL;
      else process.env.NODE_URL = prev.NODE_URL;
      if (prev.BROWSER_PACKAGE_CLUSTER_MODE === undefined) delete process.env.BROWSER_PACKAGE_CLUSTER_MODE;
      else process.env.BROWSER_PACKAGE_CLUSTER_MODE = prev.BROWSER_PACKAGE_CLUSTER_MODE;
    }
  });
});
