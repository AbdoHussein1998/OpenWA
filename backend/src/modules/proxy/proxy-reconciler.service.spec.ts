import { ProxyReconcilerService } from './proxy-reconciler.service';

describe('ProxyReconcilerService',()=>{
  it('advances past a full batch of busy sessions and wraps back on the following tick', async () => {
    const busy = Array.from({length:25}, (_,i) => ({id:String(i),sessionId:String(i),action:'STOP_ONLY'}));
    const jobs = {
      due: jest.fn(async (_owner: string, _limit: number, after?: string) =>
        after === '24' ? [{id:'25',sessionId:'ready',action:'KEEP_STOPPED'}] : busy),
      completeNeverStartedStop: jest.fn().mockResolvedValue({}),
    };
    const sessions = { isProxyLifecycleBusy:(id:string)=>id!=='ready', canReconcileIdleStop:()=>true,
      discardVerifiedProxyStopHandle:jest.fn(), publishCommittedProxyStop:jest.fn() };
    const worker = new ProxyReconcilerService(jobs as never,{reserve:()=>()=>{}} as never,
      sessions as never,{nodeId:'node', owns:()=>false} as never,{} as never);
    await worker.tick();
    await worker.tick();
    await worker.tick();
    expect(jobs.completeNeverStartedStop).toHaveBeenCalledWith('25');
    expect(jobs.due.mock.calls.map(call=>call[2])).toEqual([undefined,'24',undefined]);
  });

  it('defers restart work without claiming or spending retries when tracking is disabled', async () => {
    const previous = process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED;
    process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED = 'false';
    try {
      const jobs = {
        due: jest.fn().mockResolvedValue([
          { id: 'replace', sessionId: 'a', action: 'RESTART_IF_RUNNING' },
          { id: 'start', sessionId: 'b', action: 'START_IF_AUTHORIZED' },
          { id: 'stop', sessionId: 'c', action: 'STOP_ONLY' },
        ]),
        claim: jest.fn().mockResolvedValue(null),
        retry: jest.fn(),
      };
      const sessions = { isProxyLifecycleBusy: () => false, canReconcileIdleStop: () => false,
        discardVerifiedProxyStopHandle: jest.fn() };
      const worker = new ProxyReconcilerService(jobs as never, {reserve: () => () => {}} as never,
        sessions as never, {nodeId: 'node', owns: () => true} as never, {} as never);
      await worker.tick();
      expect(jobs.claim).toHaveBeenCalledTimes(1);
      expect(jobs.claim).toHaveBeenCalledWith('stop', 'node');
      expect(jobs.retry).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED;
      else process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED = previous;
    }
  });

  it('never claims a remote or same-node-but-unowned job',async()=>{
    const jobs={due:jest.fn().mockResolvedValue([{id:'foreign',sessionId:'foreign'},{id:'local',sessionId:'local'}]),
      completeNeverStartedStop:jest.fn().mockResolvedValue(null),claim:jest.fn().mockResolvedValue({jobId:'local'}),retry:jest.fn()};
    const release=jest.fn();
    const worker=new ProxyReconcilerService(jobs as never,{reserve:()=>release} as never,
      {isProxyLifecycleBusy:()=>false,discardVerifiedProxyStopHandle:jest.fn().mockResolvedValue(undefined),publishCommittedProxyStop:jest.fn().mockResolvedValue(undefined),canReconcileIdleStop:()=>false,hasLocalProxyRuntime:()=>true} as never,{nodeId:'node',owns:(id:string)=>id==='local'} as never, {} as never);
    await worker.tick();
    expect(jobs.claim).toHaveBeenCalledTimes(1);
    expect(jobs.claim).toHaveBeenCalledWith('local','node');
    expect(jobs.retry).toHaveBeenCalledWith({jobId:'local'},'RETIREMENT_UNVERIFIED');
    expect(jobs.completeNeverStartedStop).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });
  it('completes only the database-proven stop path',async()=>{
    const operation = { operationId: 'operation' };
    const audit = { record: jest.fn().mockResolvedValue(undefined) };
    const jobs={due:jest.fn().mockResolvedValue([{id:'j',sessionId:'s'}]),
      completeNeverStartedStop:jest.fn().mockResolvedValue({ completedOperation: operation }),claim:jest.fn()};
    const worker=new ProxyReconcilerService(jobs as never,{reserve:()=>()=>{}} as never,
      {isProxyLifecycleBusy:()=>false,discardVerifiedProxyStopHandle:jest.fn().mockResolvedValue(undefined),publishCommittedProxyStop:jest.fn().mockResolvedValue(undefined),canReconcileIdleStop:()=>true,hasLocalProxyRuntime:()=>false} as never,{nodeId:'node',owns:()=>false} as never, audit as never);
    await worker.tick();
    expect(jobs.completeNeverStartedStop).toHaveBeenCalledWith('j');
    expect(jobs.claim).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith('completed', undefined, operation);
  });

  it('recovers already-committed retirement without attempting runtime control', async () => {
    const operation = {operationId:'operation'};
    const jobs = {due:jest.fn().mockResolvedValue([{id:'job',sessionId:'session'}]),
      completeNeverStartedStop:jest.fn().mockResolvedValue(null), recoverVerifiedStop:jest.fn().mockResolvedValue({completedOperation:operation}),claim:jest.fn()};
    const audit = {record:jest.fn().mockResolvedValue(undefined)};
    const worker = new ProxyReconcilerService(jobs as never,{reserve:()=>()=>{}} as never,
      {isProxyLifecycleBusy:()=>false,discardVerifiedProxyStopHandle:jest.fn().mockResolvedValue(undefined),publishCommittedProxyStop:jest.fn().mockResolvedValue(undefined),canReconcileIdleStop:()=>true,hasLocalProxyRuntime:()=>false} as never,{nodeId:'new-node',owns:()=>false} as never,audit as never);
    await worker.tick();
    expect(jobs.recoverVerifiedStop).toHaveBeenCalledWith('job',undefined);
    expect(jobs.claim).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith('completed',undefined,operation);
  });

  it('never starts retirement I/O or publishes success after renewal failure', async () => {
    const lease = {jobId:'job'};
    const jobs = {due:jest.fn().mockResolvedValue([{id:'job',sessionId:'session',action:'STOP_ONLY'}]),
      claim:jest.fn().mockResolvedValue(lease),bindLiveStop:jest.fn().mockResolvedValue(undefined),
      renew:jest.fn().mockRejectedValue(new Error('lease lost')),completeLiveStop:jest.fn(),retry:jest.fn().mockResolvedValue(undefined)};
    const runtime = {attemptId:'attempt',retire:jest.fn(),forget:jest.fn()};
    const worker = new ProxyReconcilerService(jobs as never,{reserve:()=>()=>{}} as never,
      {isProxyLifecycleBusy:()=>false,discardVerifiedProxyStopHandle:jest.fn().mockResolvedValue(undefined),publishCommittedProxyStop:jest.fn().mockResolvedValue(undefined),canReconcileIdleStop:()=>false,hasLocalProxyRuntime:()=>true,captureProxyStop:()=>runtime} as never,{nodeId:'node',owns:()=>true} as never,{} as never);
    await worker.tick();
    expect(runtime.retire).not.toHaveBeenCalled();
    expect(jobs.completeLiveStop).not.toHaveBeenCalled();
    expect(runtime.forget).not.toHaveBeenCalled();
    expect(jobs.retry).toHaveBeenCalledWith(lease,'RETIREMENT_UNVERIFIED');
  });

  it.each(['success', 'retirement fails', 'completion fails', 'audit fails'])('binds before teardown and keeps the handle on failure (%s)', async outcome => {
    const lease = { jobId: 'job' };
    const order: string[] = [];
    const jobs = {
      due: jest.fn().mockResolvedValue([{ id: 'job', sessionId: 'session', action: 'KEEP_STOPPED' }]),
      claim: jest.fn().mockResolvedValue(lease),
      renew: jest.fn().mockResolvedValue(undefined),
      bindLiveStop: jest.fn(() => { order.push('bind'); }),
      completeLiveStop: jest.fn(() => {
        order.push('complete');
        if (outcome === 'completion fails') throw new Error('stale claim');
        return { operationId: 'operation' };
      }),
      retry: jest.fn(() => { order.push('retry'); }),
    };
    const audit = { record: jest.fn(() => {
      order.push('audit');
      if (outcome === 'audit fails') throw new Error('audit storage unavailable');
    }) };
    const runtime = {
      attemptId: 'attempt',
      retire: jest.fn(() => {
        order.push('retire');
        if (outcome === 'retirement fails') throw new Error('transport still open');
      }),
      forget: jest.fn(() => { order.push('forget'); }),
    };
    const worker = new ProxyReconcilerService(jobs as never, { reserve: () => () => {} } as never,
      {isProxyLifecycleBusy:()=>false,discardVerifiedProxyStopHandle:jest.fn().mockResolvedValue(undefined),publishCommittedProxyStop:jest.fn().mockResolvedValue(undefined),canReconcileIdleStop:()=>false,hasLocalProxyRuntime:()=>true, captureProxyStop: () => runtime } as never,
      { nodeId: 'node', owns: () => true } as never, audit as never);
    await worker.tick();
    expect(jobs.bindLiveStop).toHaveBeenCalledWith(lease, 'session', 'attempt');
    expect(order).toEqual(outcome === 'success' || outcome === 'audit fails' ? ['bind', 'retire', 'complete', 'forget', 'audit'] :
      outcome === 'retirement fails' ? ['bind', 'retire', 'retry'] : ['bind', 'retire', 'complete', 'retry']);
  });
  it.each(['success','retirement fails','replacement fails','completion fails'])('runs restart only after exact predecessor proof (%s)',async outcome=>{
    const previous=process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED;
    process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED='true';
    try {
      const lease={jobId:'job'}, admission={lease,replacementId:'replacement'}, order:string[]=[];
      let live=true;
      const jobs={due:jest.fn().mockResolvedValue([{id:'job',sessionId:'s',action:'RESTART_IF_RUNNING'}]),
        claim:jest.fn().mockResolvedValue(lease),renew:jest.fn().mockResolvedValue(undefined),
        bindRestartPredecessor:jest.fn(()=>{order.push('bind');}),
        prepareRestart:jest.fn(()=>{order.push('prepare');return admission;}),
        completeRestart:jest.fn(()=>{order.push('complete');if(outcome==='completion fails')throw Error('lost lease');return {operationId:'op'};}),
        retry:jest.fn(()=>{order.push('retry');})};
      const runtime={runtimeAttemptId:'prior',attemptId:'reference',retire:jest.fn(()=>{order.push('retire');if(outcome==='retirement fails')throw Error('still live');}),
        forget:jest.fn(()=>{live=false;order.push('forget');})};
      const sessions={isProxyLifecycleBusy:()=>false,discardVerifiedProxyStopHandle:jest.fn().mockResolvedValue(undefined),publishCommittedProxyStop:jest.fn().mockResolvedValue(undefined),canReconcileIdleStop:()=>!live,hasLocalProxyRuntime:()=>live,captureProxyStop:()=>runtime,
        recoverProxyReplacement:jest.fn().mockResolvedValue(undefined),
        reconcileProxyRestart:jest.fn(()=>{order.push('restart');if(outcome==='replacement fails')throw Error('launch failed');})};
      const audit={record:jest.fn(()=>{order.push('audit');})};
      const worker=new ProxyReconcilerService(jobs as never,{reserve:()=>()=>{}} as never,sessions as never,{nodeId:'node',owns:()=>true} as never,audit as never);
      await worker.tick();
      expect(jobs.bindRestartPredecessor).toHaveBeenCalledWith(lease,'s','prior','reference');
      expect(order).toEqual(outcome==='retirement fails'?['bind','retire','retry']:
        outcome==='replacement fails'?['bind','retire','forget','prepare','restart','retry']:
        outcome==='completion fails'?['bind','retire','forget','prepare','restart','complete','retry']:
        ['bind','retire','forget','prepare','restart','complete','audit']);
    } finally {if(previous===undefined)delete process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED;else process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED=previous;}
  });
});
