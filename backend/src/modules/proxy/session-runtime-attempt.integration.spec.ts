import { SessionRestartService } from '../session/session-restart.service';
import { SessionRestartOperation } from '../session/entities/session-restart-operation.entity';
import { AddSessionRestarts1798048000000 } from '../../database/migrations/1798048000000-AddSessionRestarts';
import { RecoveryOperation, RuntimeBinding } from './entities/runtime-binding.entity';
import { AddSessionRecoveryEvidence1798047200000 } from '../../database/migrations/1798047200000-AddSessionRecoveryEvidence';
import * as evidence from './runtime-evidence';
import { ConfigService } from '@nestjs/config';
import { fork } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DurableSessionDeletion } from '../session/durable-session-deletion';
import { withProxyMutationTransaction } from './proxy-allocation-lock';
import { SessionCrashRecovery } from '../session/session-crash-recovery';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { BrowserSwitchGate } from '../../engine/browser/browser-switch-gate';
import { evidenceRouteIdentity, evidenceRuntimeIdentity, VERIFIER } from './proxy-network-evidence';
import { DataSource } from 'typeorm';
import { AddManagedProxyFoundation1789614000000 } from '../../database/migrations/1789614000000-AddManagedProxyFoundation';
import { AddSessionRuntimeAttempts1789617600000 } from '../../database/migrations/1789617600000-AddSessionRuntimeAttempts';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { SessionOwnershipService } from '../session/session-ownership.service';
import { SessionEngineLifecycle } from '../session/session-engine-lifecycle.service';
import { ProxyReconcilerService } from './proxy-reconciler.service';
import { Proxy } from './entities/proxy.entity';
import { ProxyOperation } from './entities/proxy-operation.entity';
import { ProxyReconfigurationJob } from './entities/proxy-reconfiguration-job.entity';
import { SessionRuntimeAttempt } from './entities/session-runtime-attempt.entity';
import { ProxyAllocationContextService } from './proxy-allocation-context.service';
import { ProxyJobStoreService } from './proxy-job-store.service';
import { ProxyRegistryService } from './proxy-registry.service';
import { ProxySecretService } from './proxy-secret.service';
import { ProxyReconfigurationService } from './proxy-reconfiguration.service';
import { ProxyResolverService } from './proxy-resolver.service';
import { SessionRuntimeAttemptService, type RuntimeReservation } from './session-runtime-attempt.service';

// Fixture proof only. PostgreSQL uses a unique schema in the disposable test database.
describe('durable session runtime attempts', () => {
  let ds: DataSource, ledger: SessionRuntimeAttemptService, resolver: ProxyResolverService;
  let ownership: SessionOwnershipService, oldFlag: string | undefined;
  const postgres = process.env.DATABASE_TYPE === 'postgres';
  let schema: string | undefined;
  let directory: string | undefined;
  beforeEach(async () => {
    oldFlag = process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED;
    process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED = 'true';
    const entities = [SessionRestartOperation,RecoveryOperation,RuntimeBinding,Session,Proxy,ProxyOperation,ProxyReconfigurationJob,SessionRuntimeAttempt];
    if (postgres) {
      schema = 'attempt_test_' + randomUUID().replace(/-/g, '');
      ds = await new DataSource({type:'postgres', entities, schema, synchronize:false,
        host:process.env.DATABASE_HOST || 'localhost', port:Number(process.env.DATABASE_PORT || 5432),
        username:process.env.DATABASE_USERNAME, password:process.env.DATABASE_PASSWORD,
        database:process.env.DATABASE_NAME, extra:{options:`-c search_path=${schema},public`}}).initialize();
      await ds.query(`CREATE SCHEMA "${schema}"`);
    } else {
      directory = mkdtempSync(join(tmpdir(), 'openwa-restart-'));
      ds = await new DataSource({type:'better-sqlite3', database:join(directory,'fixture.db'), synchronize:false, entities}).initialize();
    }
    const date = postgres ? 'timestamp' : 'text';
    const created = postgres ? 'timestamp' : 'datetime';
    await ds.query(`CREATE TABLE sessions (id varchar PRIMARY KEY NOT NULL, name text UNIQUE NOT NULL,
      "ownerTeamLeaderId" varchar, status text NOT NULL DEFAULT 'created', phone text, "targetPhone" text,
      "pushName" text, config text DEFAULT '{}', "proxyUrl" text, "proxyType" text, "connectedAt" ${date},
      "lastActiveAt" ${date}, "nodeId" text, "claimedAt" ${date}, "nodeUrl" text, "leaseExpiresAt" ${date},
      "createdAt" ${created} NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" ${created} NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    await ds.transaction(manager => new AddManagedProxyFoundation1789614000000().up(manager.queryRunner!));
    await ds.transaction(manager => new AddSessionRuntimeAttempts1789617600000().up(manager.queryRunner!));
    await ds.transaction(manager=>new AddSessionRecoveryEvidence1798047200000().up(manager.queryRunner!));
    await ds.transaction(manager=>new AddSessionRestarts1798048000000().up(manager.queryRunner!));
    ledger = new SessionRuntimeAttemptService(ds);
    ownership = new SessionOwnershipService(ds.getRepository(Session),new ConfigService({session:{nodeId:'fixture-owner'}}),ledger);
    const context = {capture: () => ({runtime:{engine:'baileys',key:'fixture',runtimeKind:null,retirementKind:'baileys'},support:()=> 'verified'}),
      assertCurrent:()=>undefined} as unknown as ProxyAllocationContextService;
    resolver = new ProxyResolverService(ds, {} as ProxyRegistryService, context, ledger);
  });
  afterEach(async () => {
    if (oldFlag === undefined) delete process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED;
    else process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED = oldFlag;
    if (ds?.isInitialized) {
      try { if (schema) await ds.query(`DROP SCHEMA "${schema}" CASCADE`); }
      finally { await ds.destroy(); }
    }
    if (directory) rmSync(directory, {recursive:true, force:true});
  });
  it.each([
    ['bound', 'ACTIVE'], ['retiring', 'RETIRING'], ['retired', 'RETIRED'], ['prepared', 'RETIRED'],
    ['reserved', 'RETIRED,RESERVED'], ['active', 'RETIRED,ACTIVE'], ['committing', 'RETIRED,ACTIVE'],
    ['committed', 'RETIRED,ACTIVE'], ['closed', 'RETIRED,RETIRED'],
  ])('recovers conservatively after worker death at %s', async (stage, states) => {
    const id = randomUUID();
    const sessions = ds.getRepository(Session);
    await sessions.insert({id,name:id,everStarted:false,phone:'123'});
    const child = fork(join(__dirname,'../../../scripts/proxy-restart-worker.cjs'), [], {
      execArgv:[], env:{...process.env,PROXY_RUNTIME_ATTEMPTS_ENABLED:'true'},
    });
    await new Promise<void>((resolve, reject) => {
      let reached = false;
      // Include ts-node cold startup on constrained CI hosts. The crash
      // checkpoint itself is still synchronized by IPC, never by a sleep.
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 60000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('message', name => {
        reached = name === stage;
        child.kill('SIGKILL');
      });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        if (timedOut) reject(new Error('Worker did not reach checkpoint ' + stage + ' within 60s'));
        else if (reached && (signal === 'SIGKILL' || process.platform === 'win32')) resolve();
        else reject(new Error('Worker exited at ' + stage + ' with ' + (signal ?? code)));
      });
      child.send({options:{...ds.options,entities:undefined}, stage, id});
    });
    const recovery = new SessionCrashRecovery(sessions, ownership.nodeId);
    expect(await recovery.recover(id)).toBe('OWNER_FENCED');
    const jobs = ds.getRepository(ProxyReconfigurationJob);
    const job = await jobs.findOneByOrFail({sessionId:id});
    const committed = stage === 'committed' || stage === 'closed';
    expect(job.status).toBe(committed ? 'SUCCEEDED' : 'RUNNING');
    const operation = await ds.getRepository(ProxyOperation).findOneByOrFail({id:job.operationId});
    expect(operation.status).toBe(committed ? 'COMPLETED' : 'PROCESSING');
    const expired = new Date(Date.now()-1000);
    await sessions.update(id,{claimedAt:new Date(Date.now()-60000),leaseExpiresAt:expired});
    if (!committed) await jobs.update(job.id,{leaseUntil:expired});
    const outcome = stage === 'closed' ? 'RECOVERED' : committed ? 'RUNTIME_UNVERIFIED' : 'JOB_FENCED';
    expect(await recovery.recover(id)).toBe(outcome);
    for (let i=0; i<3; i++) expect(await ownership.claim(id)).toBe(stage === 'closed');
    const attempts = await ds.getRepository(SessionRuntimeAttempt).find({where:{sessionId:id},order:{lifecycleGeneration:'ASC'}});
    expect(attempts.map(a=>a.state).join(',')).toBe(states);
    expect(await sessions.findOneByOrFail({id})).toMatchObject({name:id,phone:'123',lifecycleIntent:'RUN'});
  }, 75000);

  (process.platform === 'linux' ? it : it.skip)('rehearses one stopped canary, evidence withdrawal and rollback to its prior proxy', async () => {
    // Synthetic measurements and an ephemeral trust root. No agent, socket or account.
    const root = mkdtempSync(join(tmpdir(), 'openwa-canary-'));
    const file = join(root, 'report.json');
    const env = jest.replaceProperty(process, 'env', {...process.env});
    const {publicKey, privateKey} = generateKeyPairSync('ed25519');
    const hash = (data: Buffer|string) => createHash('sha256').update(data).digest('hex');
    const runtime = {engine:'baileys', runtimeKind:null, retirementKind:'baileys', instance:{},
      key:JSON.stringify({name:'@whiskeysockets/baileys',version:'7.0.0-rc.14'})};
    const deployment = hash('isolated-test-image');
    const observer = hash('fixture-only');
    const host = '8.8.8.8';
    function publish(ports: number[]) {
      const observations = {proxyConnections:2,proxiedOriginRequests:4,directOriginRequests:0,
        unexpectedDnsRequests:0,unexpectedIpv6Requests:0,unexpectedUdpRequests:0,droppedPackets:0};
      const checks = {websocket:true,mediaUpload:true,mediaDownload:true,mediaRetry:true,auxiliaryRequests:true,
        proxyUnavailable:true,authenticationFailure:true,directEgressBlocked:true,directControl:true,
        reconnect:true,restart:true,reassignment:true,webRtcPolicy:true};
      const payload = Buffer.from(JSON.stringify({schemaVersion:3,verifierVersion:VERIFIER,
        runtimeSha256:evidenceRuntimeIdentity(runtime,deployment),deploymentSha256:deployment,observerSha256:observer,
        entries:ports.map(port=>({routeSha256:evidenceRouteIdentity({mode:'proxy',protocol:'http',host,port}),
          checkedAtMs:Date.now()-1000,expiresAtMs:Date.now()+120000,checks,observations,
          observationsSha256:hash(JSON.stringify(observations))}))}));
      const bytes = Buffer.from(JSON.stringify({payload:payload.toString('base64'),
        signature:sign(null,payload,privateKey).toString('base64')}));
      writeFileSync(file,bytes,{mode:0o600});
      process.env.PROXY_NETWORK_EVIDENCE_SHA256 = hash(bytes);
    }
    try {
      Object.assign(process.env,{PROXY_NETWORK_EVIDENCE_ENABLED:'true',PROXY_REGISTRY_ENABLED:'true',
        PROXY_NETWORK_EVIDENCE_FILE:file,PROXY_NETWORK_DEPLOYMENT_SHA256:deployment,
        PROXY_NETWORK_OBSERVER_SHA256:observer,
        PROXY_NETWORK_EVIDENCE_PUBLIC_KEY:publicKey.export({format:'der',type:'spki'}).toString('base64')});
      const config = new ConfigService();
      const contexts = new ProxyAllocationContextService({readProxyAllocationRuntime:()=>runtime} as never,
        new BrowserSwitchGate(),config);
      const registry = new ProxyRegistryService(ds,new ProxySecretService(config),contexts);
      const changes = new ProxyReconfigurationService(ds,registry,contexts);
      const jobs = new ProxyJobStoreService(ds,ledger);
      const id = randomUUID();
      await ds.getRepository(Session).insert({id,name:id,everStarted:false,phone:'123',lifecycleIntent:'STOP'});
      const setup = async (port:number) => {
        const proxy = await registry.create({name:String(port),scheme:'http',host,port,authMethod:'none'});
        await ds.getRepository(Proxy).update(proxy.id,{lastTestStatus:'SUCCEEDED',lastTestAt:new Date()});
        return proxy.id;
      };
      const prior = await setup(8080);
      const candidate = await setup(8443);
      async function bind(proxyId:string, deploy = true) {
        const {response} = await changes.assign({actorId:'admin',sessionIds:[id],proxyId,startPolicy:'preserve',
          ...(deploy ? {scope:'deploy' as const,capacity:1} : {scope:'single' as const})});
        const job = await ds.getRepository(ProxyReconfigurationJob).findOneByOrFail({operationId:response.id});
        expect(job.action).toBe('KEEP_STOPPED');
        await jobs.recoverVerifiedStop(job.id);
        expect(await ds.getRepository(ProxyOperation).findOneByOrFail({id:response.id})).toMatchObject({status:'COMPLETED'});
        expect(await ds.getRepository(Session).findOneByOrFail({id})).toMatchObject({
          assignedProxyId:proxyId,lifecycleIntent:'STOP',everStarted:false,phone:'123',nodeId:null});
        expect(await ledger.hasHistory(ds.manager,id)).toBe(false);
      }
      publish([8080,8443]);
      await bind(prior);
      const check = contexts.assertCurrent.bind(contexts);
      jest.spyOn(contexts,'assertCurrent').mockImplementationOnce(context=>{
        rmSync(file);
        check(context);
      });
      await expect(bind(candidate)).rejects.toMatchObject({response:{code:'PROXY_RUNTIME_EVIDENCE_REQUIRED'}});
      expect(await ds.getRepository(ProxyOperation).count()).toBe(1);
      expect(await ds.getRepository(ProxyReconfigurationJob).count()).toBe(1);
      expect(await registry.count(ds.manager,prior)).toBe(1);
      expect(await registry.load(ds.manager,candidate)).toMatchObject({status:'SAVED'});
      publish([8080,8443]);
      await bind(candidate);
      publish([8080]);
      await bind(prior,false);
      await expect(bind(candidate,false)).rejects.toMatchObject({response:{code:'PROXY_ELIGIBILITY_UNCERTAIN'}});
      expect(await registry.count(ds.manager,candidate)).toBe(0);
      expect(await registry.count(ds.manager,prior)).toBe(1);
    } finally {
      env.restore();
      rmSync(root,{recursive:true,force:true});
    }
  },30000);

  it('can reserve and delete an unused assigned session without deleting its proxy',async()=>{
    const id=randomUUID();
    await ds.getRepository(Session).insert({id,name:id,everStarted:false});
    const registry=new ProxyRegistryService(ds,new ProxySecretService(new ConfigService()));
    const saved=await registry.create({name:'delete-test',scheme:'http',host:'fixture.invalid',port:8080,authMethod:'none'});
    await ds.getRepository(Proxy).update(saved.id,{status:'DEPLOYED',capacity:1,deployedAt:new Date(),lastTestStatus:'TUNNEL_TIMEOUT',lastTestAt:new Date()});
    const context={reserve:()=>()=>{}} as unknown as ProxyAllocationContextService;
    await new ProxyReconfigurationService(ds,registry,context).assign({offline:true,actorId:'admin',scope:'bulk',sessionIds:[id],proxyId:saved.id});
    const deletion=new DurableSessionDeletion(ds,'runtime:'+randomUUID(),true);
    await ds.getRepository(Session).update(id,{everStarted:true});
    await expect(deletion.reserve(id,id)).rejects.toMatchObject({response:{code:'PROXY_RETIREMENT_NOT_READY'}});
    await ds.getRepository(Session).update(id,{everStarted:false});
    const held=await deletion.reserve(id,id);
    expect(await registry.count(ds.manager,saved.id)).toBe(1);
    await withProxyMutationTransaction(ds,async manager=>{
      const current=await deletion.assertCurrent(manager,held);
      await manager.remove(current);
    });
    expect(await registry.count(ds.manager,saved.id)).toBe(0);
    expect(await ds.getRepository(Proxy).existsBy({id:saved.id})).toBe(true);
  });

  it('allows a failed unpaired trial to change proxy only after verified retirement', async () => {
    const id = await session();
    const env = jest.replaceProperty(process,'env',{...process.env,PROXY_TRIAL_SESSION_ID:id});
    try {
      const registry = new ProxyRegistryService(ds,new ProxySecretService(new ConfigService()));
      const context = {reserve:()=>()=>{}} as unknown as ProxyAllocationContextService;
      const changes = new ProxyReconfigurationService(ds,registry,context);
      const create = async (port:number) => {
        const p=await registry.create({name:String(port),scheme:'http',host:'fixture.invalid',port,authMethod:'none'});
        await ds.getRepository(Proxy).update(p.id,{status:'DEPLOYED',capacity:2,deployedAt:new Date(),lastTestAt:new Date(),lastTestStatus:'TUNNEL_REFUSED'});
        return p.id;
      };
      const first = await create(8080), second = await create(8081);
      const attempt = await admit(id);
      await ds.getRepository(Session).update(id,{assignedProxyId:first,phone:null,status:SessionStatus.FAILED,proxyConfigVersion:1});
      const command={offline:true,actorId:'admin',scope:'bulk' as const,sessionIds:[id],proxyId:second};
      await expect(changes.assign(command)).rejects.toMatchObject({response:{code:'PROXY_OFFLINE_ONLY'}});
      await retire(attempt);
      await ownership.release(id);
      await expect(changes.assign({...command,scope:'single',proxyId:null})).rejects.toMatchObject({response:{code:'PROXY_OFFLINE_ONLY'}});
      await changes.assign(command);
      expect(await ds.getRepository(Session).findOneByOrFail({id})).toMatchObject({
        assignedProxyId:second,everStarted:true,status:SessionStatus.FAILED,proxyConfigVersion:2});
    } finally { env.restore(); }
  });
  it.each(['SUCCEEDED','TUNNEL_TIMEOUT'])('saves and removes an offline assignment after %s without admitting a runtime', async lastTestStatus => {
    const id=randomUUID(), busy=await session();
    await ds.getRepository(Session).insert({id,name:id,everStarted:false});
    const context={reserve:()=>()=>{},capture:()=>{throw new Error('no engine expected');}} as unknown as ProxyAllocationContextService;
    const registry=new ProxyRegistryService(ds,new ProxySecretService(new ConfigService()));
    const changes=new ProxyReconfigurationService(ds,registry,context);
    const target=await registry.create({name:'offline',scheme:'http',host:'fixture.invalid',port:8080,authMethod:'none'});
    await ds.getRepository(Proxy).update(target.id,{status:'DEPLOYED',capacity:2,deployedAt:new Date()});
    const command={offline:true,actorId:'admin',scope:'bulk' as const,sessionIds:[id],proxyId:target.id};
    await expect(changes.assign(command)).rejects.toMatchObject({response:{code:'PROXY_TEST_REQUIRED'}});
    await ds.getRepository(Proxy).update(target.id,{lastTestStatus, lastTestAt:new Date()});
    await expect(changes.assign({...command,startPolicy:'start'})).rejects.toMatchObject({response:{code:'PROXY_OFFLINE_ONLY'}});
    await expect(changes.assign({...command,sessionIds:[id,busy]})).rejects.toMatchObject({response:{code:'PROXY_OFFLINE_ONLY'}});
    expect(await registry.count(ds.manager,target.id)).toBe(0);
    const result=await changes.assign(command);
    expect(result.response).toMatchObject({status:'COMPLETED',affectedCount:1,succeededCount:1});
    expect(await registry.count(ds.manager,target.id)).toBe(1);
    expect(await ds.getRepository(ProxyReconfigurationJob).findOneByOrFail({sessionId:id})).toMatchObject({
      status:'SUCCEEDED',retirementRequired:false,attempts:0});
    await changes.assign({...command,scope:'single',proxyId:null});
    expect(await ds.getRepository(Session).findOneByOrFail({id})).toMatchObject({
      assignedProxyId:null,everStarted:false,lifecycleIntent:'UNSPECIFIED',status:'created'});
    expect(await ledger.hasHistory(ds.manager,id)).toBe(false);
  });

  it('requires exact external evidence and consumes it once',async()=>{
    const id=await session();
    const first=await admit(id);
    await ledger.activate(first);
    const now=Date.now();
    const repo=ds.getRepository(SessionRuntimeAttempt);
    await repo.update(first.id,{runtimeKind:'chromium-direct',reservedAt:new Date(now-4000)});
    const row=await repo.findOneByOrFail({id:first.id});
    await ds.getRepository(Session).update(id,{claimedAt:new Date(now-5000),leaseExpiresAt:new Date(now-500),lifecycleIntent:'RUN',status:SessionStatus.READY});
    const recovery=new SessionCrashRecovery(ds.getRepository(Session),'runtime:'+randomUUID());
    const old=process.env.SESSION_RECOVERY_MODE;
    const spy=jest.spyOn(evidence,'readExit').mockResolvedValue({incarnation:row.incarnation,container:'a'.repeat(64),
      daemon:'fixture',started:now-10000,finished:now-1000,observed:now});
    try{
      process.env.SESSION_RECOVERY_MODE='verified';
      expect(await recovery.recover(id)).toBe('RUNTIME_UNVERIFIED');
      const browserId=randomUUID();
      await ds.getRepository(RuntimeBinding).insert({sessionId:id,browserId,attemptId:first.id,incarnation:row.incarnation,
        fingerprint:row.providerFingerprint,boundAt:String(now-3000)});
      process.env.SESSION_RECOVERY_MODE='observe';
      expect(await recovery.recover(id)).toBe('RUNTIME_UNVERIFIED');
      process.env.SESSION_RECOVERY_MODE='verified';
      const review=await recovery.review(id,'admin');
      expect(review.eligible).toBe(true);
      const command={revision:review.revision!,requestId:randomUUID()};
      await expect(recovery.review(id,'other',command)).rejects.toThrow();
      expect(await ds.getRepository(RecoveryOperation).count()).toBe(0);
      await expect(recovery.review(id,'admin',command,()=>true)).rejects.toThrow();
      expect(await recovery.review(id,'admin',command)).toMatchObject({result:'RECOVERED',operationId:command.requestId});
      expect(await recovery.review(id,'admin',command,()=>true)).toMatchObject({result:'RECOVERED',replayed:true});
      expect(await ds.getRepository(RecoveryOperation).count()).toBe(1);
      expect((await repo.findOneByOrFail({id:first.id})).retirementReference).toBe('chromium-direct:'+browserId);
    }finally{spy.mockRestore();if(old===undefined) delete process.env.SESSION_RECOVERY_MODE;else process.env.SESSION_RECOVERY_MODE=old;}
  });
  it('allows one recovery across two independent workers', async () => {
    const id = await session();
    const attempt = await admit(id);
    await ledger.activate(attempt);
    await retire(attempt);
    await ds.getRepository(Session).update(id, {
      claimedAt: new Date(Date.now()-5000), leaseExpiresAt: new Date(Date.now()-500),
    });
    const workers = [1,2].map(() => fork(join(__dirname,'../../../scripts/proxy-restart-worker.cjs'), [], {
      execArgv: [], env: {...process.env, SESSION_RECOVERY_MODE:'off'},
    }));
    let ready = 0;
    try {
      const results = await Promise.all(workers.map(worker => new Promise<string>((resolve,reject) => {
        let outcome: string | undefined;
        const timer = setTimeout(() => worker.kill(), 60000);
        worker.once('error', reject);
        worker.once('exit', code => {
          clearTimeout(timer);
          if(code===0 && outcome) resolve(outcome);
          else reject(new Error('Recovery worker exited without a result'));
        });
        worker.on('message', (message:string) => {
          if (message !== 'ready') outcome = message;
          else if (++ready === workers.length) workers.forEach(child => child.send('go'));
        });
        worker.send({options:{...ds.options,entities:undefined},stage:'recover',id});
      })));
      expect(results.sort()).toEqual(['RECOVERED','UNCHANGED']);
      expect(await ds.getRepository(Session).findOneByOrFail({id})).toMatchObject({
        status:SessionStatus.DISCONNECTED, nodeId:null, phone:'123',
      });
    } finally {
      for (const worker of workers) if (worker.exitCode === null) worker.kill();
    }
  },75000);

  it('advances beyond a full page of blocked sessions', async () => {
    const sessions = ds.getRepository(Session);
    const expires = new Date(Date.now() - 1000);
    await sessions.insert(Array.from({length:64}, (_,i) => ({
      id: 'blocked-'+i, name: 'blocked-'+i, nodeId: 'unknown', leaseExpiresAt: expires,
    })));
    await sessions.insert({id:'later',name:'later',everStarted:false,nodeId:'runtime:'+randomUUID(),
      claimedAt:new Date(Date.now()-5000),leaseExpiresAt:expires});
    const recovery = new SessionCrashRecovery(sessions,'runtime:'+randomUUID());
    const restored = jest.fn();
    expect(await recovery.scanPage(restored)).toEqual({OWNER_FENCED:64});
    expect(restored).not.toHaveBeenCalled();
    expect(await recovery.scanPage(restored)).toEqual({RECOVERED:1});
    expect(restored).toHaveBeenCalledWith('later');
  });

  it('emits one delayed restore after verified retirement and lease expiry', async () => {
    const id = await session();
    const attempt = await admit(id);
    await ledger.activate(attempt);
    await retire(attempt);
    const sessions = ds.getRepository(Session);
    const recovery = new SessionCrashRecovery(sessions,'runtime:'+randomUUID());
    const restored = jest.fn();
    await recovery.scanPage(restored);
    expect(restored).not.toHaveBeenCalled();
    await sessions.update(id,{claimedAt:new Date(Date.now()-5000),leaseExpiresAt:new Date(Date.now()-500)});
    await recovery.scanPage(restored);
    await recovery.scanPage(restored);
    expect(restored).toHaveBeenCalledTimes(1);
    expect(restored).toHaveBeenCalledWith(id);
  });
  async function session() {
    const id = randomUUID();
    await ds.getRepository(Session).insert({id,name:id,everStarted:false,phone:'123'});
    expect(await ownership.claim(id)).toBe(true);
    return id;
  }
  const admit = async (id: string) => (await resolver.admitRuntime(await resolver.resolve(id),ownership.nodeId,randomUUID())).reservation!;
  async function retire(attempt: RuntimeReservation) {
    // Simulate a trusted adapter that has actually closed its exact transport.
    const ref = `baileys:${attempt.id}`;
    await ledger.beginRetirement(attempt,ref);
    await ledger.finishRetirement(attempt,ref);
  }
  it.each([false,true])('controlled restart persists one operation and requires retirement %s',async success=>{
    const id=await session();
    let current=await admit(id);
    await ledger.activate(current);
    const first=current.id;
    const audit={logInfo:jest.fn()};
    const service={
      restartTarget:()=>current,isProxyLifecycleBusy:()=>false,
      restartOwned:jest.fn(async (_id:string,_old:string,_gen:number,_v:number,verified:()=>Promise<void>)=>{
        if(success)await retire(current);
        await verified();
        current=await admit(id);
        await ledger.activate(current);
      }),
    };
    const coordinator=new SessionRestartService(ds,service as never,audit as never);
    const cmd={requestId:randomUUID(),revision:(await coordinator.review(id,'admin')).revision!};
    await expect(coordinator.submit(id,'other',cmd)).rejects.toThrow();
    const requests=await Promise.all([coordinator.submit(id,'admin',cmd),coordinator.submit(id,'admin',cmd)]);
    expect(requests[0].operationId).toBe(requests[1].operationId);
    for(let i=0;i<100&&!audit.logInfo.mock.calls.length;i++)await new Promise(r=>setTimeout(r,20));
    expect(service.restartOwned).toHaveBeenCalledTimes(1);
    expect(audit.logInfo).toHaveBeenCalledTimes(1);
    expect(current.id===first).toBe(!success);
    expect(await coordinator.read(id,cmd.requestId)).toMatchObject({active:false,state:success?'launched':'blocked'});
    const fresh=await coordinator.review(id,'admin');
    await expect(coordinator.submit(id,'admin',{requestId:randomUUID(),revision:fresh.revision!})).rejects.toMatchObject({status:429});
  });

  it('tracks repeated launches, persists STOP, and preserves lineage when enrollment is disabled', async () => {
    const id = await session();
    const first = await admit(id);
    await ledger.activate(first);
    expect(await ledger.requestStop(id,ownership.nodeId,true)).toBe(true);
    await expect(ledger.assertAdmitted(first)).rejects.toThrow();
    await retire(first);
    await ds.getRepository(Session).update(id,{status:SessionStatus.DISCONNECTED});
    await ownership.release(id);
    expect(await ownership.claim(id)).toBe(true);
    await resolver.prepareUserStart(id,ownership.nodeId);
    process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED = 'false';
    const second = await admit(id);
    expect(second.id).not.toBe(first.id);
    expect(await ds.getRepository(SessionRuntimeAttempt).countBy({sessionId:id})).toBe(2);
    expect(await ledger.hasRetiredLineage(ds.manager,id)).toBe(false);
    await retire(second);
    expect(await ledger.hasRetiredLineage(ds.manager,id)).toBe(true);
    expect(await ds.getRepository(Session).findOneByOrFail({id})).toMatchObject({phone:'123',everStarted:true,lifecycleIntent:'RUN'});
  });
  it('rejects a second reservation, ownership release and foreign incarnation even after lease expiry', async () => {
    const id = await session();
    const first = await admit(id);
    await expect(admit(id)).rejects.toThrow();
    await ownership.release(id);
    expect((await ds.getRepository(Session).findOneByOrFail({id})).nodeId).toBe(ownership.nodeId);
    await ds.getRepository(Session).update(id,{leaseExpiresAt:new Date(Date.now()-1000)});
    const other = new SessionRuntimeAttemptService(ds);
    const peer = new SessionOwnershipService(ds.getRepository(Session),new ConfigService({session:{nodeId:'peer'}}),other);
    expect(await peer.claim(id)).toBe(false);
    await expect(other.beginRetirement(first,`baileys:${first.id}`)).rejects.toThrow();
    expect(await ledger.hasOpen(ds.manager,id)).toBe(true);
  });
  async function deletionFixture(retired: boolean, failed = false, expired = true) {
    const id = await session();
    const attempt = await admit(id);
    await ledger.activate(attempt);
    await ledger.requestStop(id,ownership.nodeId,true);
    if (retired) await retire(attempt);
    const row = await ds.getRepository(Session).findOneByOrFail({id});
    const proxyId = randomUUID(), operationId = randomUUID(), jobId = randomUUID();
    await ds.getRepository(Proxy).insert({id:proxyId,name:'fixture',scheme:'http',host:'fixture.invalid',port:8080,status:'DELETING'});
    await ds.getRepository(ProxyOperation).insert({id:operationId,type:'PROXY_DELETE',proxyId,actorId:'admin',endpointScope:'fixture',affectedCount:1,status:failed?'FAILED':'PROCESSING'});
    await ds.getRepository(ProxyReconfigurationJob).insert({id:jobId,operationId,sessionId:id,reason:'PROXY_DELETE',action:'STOP_ONLY',
      status:failed?'FAILED':'PENDING',attempts:failed?5:0,desiredLifecycleGeneration:row.lifecycleGeneration,desiredProxyConfigVersion:row.proxyConfigVersion,
      retirementRequired:true,retirementOwnerId:ownership.nodeId,retirementAttemptId:`baileys:${attempt.id}`});
    if (expired) await ds.getRepository(Session).update(id,{leaseExpiresAt:new Date(Date.now()-1_000)});
    return {id,attempt,proxyId,operationId,jobId};
  }
  it('polls and replays committed retirement after an expired owner and worker claim', async () => {
    const f = await deletionFixture(true);
    await ds.getRepository(ProxyReconfigurationJob).update(f.jobId,{status:'RUNNING',leaseToken:randomUUID(),leaseOwner:ownership.nodeId,leaseUntil:new Date(Date.now()-1_000)});
    const jobs = new ProxyJobStoreService(ds,new SessionRuntimeAttemptService(ds));
    expect((await jobs.due('new-node')).map(j=>j.id)).toContain(f.jobId);
    expect(await jobs.recoverVerifiedStop(f.jobId)).toMatchObject({completedOperation:{operationId:f.operationId}});
    expect(await ds.getRepository(Session).findOneByOrFail({id:f.id})).toMatchObject({status:SessionStatus.DISCONNECTED,nodeId:null,lifecycleIntent:'STOP',phone:'123'});
    expect(await ds.getRepository(Proxy).findOneBy({id:f.proxyId})).toBeNull();
    expect(await jobs.recoverVerifiedStop(f.jobId)).toBeNull();
  });
  it('completes a locally owned idle tracked deletion without a new claim', async () => {
    const f = await deletionFixture(true,false,false);
    const jobs = new ProxyJobStoreService(ds,ledger);
    expect(await jobs.recoverVerifiedStop(f.jobId)).toBeNull();
    expect(await jobs.recoverVerifiedStop(f.jobId,ownership.nodeId)).toMatchObject({completedOperation:{operationId:f.operationId}});
    expect(await ds.getRepository(ProxyReconfigurationJob).findOneByOrFail({id:f.jobId})).toMatchObject({status:'SUCCEEDED',attempts:0});
    expect(await ds.getRepository(Session).findOneByOrFail({id:f.id})).toMatchObject({status:SessionStatus.DISCONNECTED,nodeId:ownership.nodeId,phone:'123'});
    expect(await ds.getRepository(Proxy).findOneBy({id:f.proxyId})).toBeNull();
  });
  it('replays committed local proof even at the total retry limit', async () => {
    const f = await deletionFixture(true,true,false);
    const jobs = new ProxyJobStoreService(ds,ledger);
    await ds.getRepository(ProxyReconfigurationJob).update(f.jobId,{attempts:8});
    expect(await jobs.requeueFailed(f.operationId,f.id,8,ownership.nodeId)).toBe(true);
    expect(await jobs.recoverVerifiedStop(f.jobId,ownership.nodeId)).toMatchObject({completedOperation:{operationId:f.operationId}});
    expect(await ds.getRepository(ProxyReconfigurationJob).findOneByOrFail({id:f.jobId})).toMatchObject({status:'SUCCEEDED',attempts:8});
  });
  it('does not poll or recover expired foreign owners with unresolved attempts', async () => {
    const f = await deletionFixture(false);
    const jobs = new ProxyJobStoreService(ds,new SessionRuntimeAttemptService(ds));
    expect((await jobs.due('new-node')).map(j=>j.id)).not.toContain(f.jobId);
    expect(await jobs.recoverVerifiedStop(f.jobId)).toBeNull();
    expect(await ds.getRepository(Proxy).findOneBy({id:f.proxyId})).toMatchObject({status:'DELETING'});
  });
  it('requeues failed verified STOP once and completes through normal recovery', async () => {
    const f = await deletionFixture(true,true);
    const jobs = new ProxyJobStoreService(ds,new SessionRuntimeAttemptService(ds));
    expect(await jobs.requeueFailed(f.operationId,f.id,5)).toBe(true);
    expect(await jobs.requeueFailed(f.operationId,f.id,5)).toBe(false);
    expect(await ds.getRepository(ProxyReconfigurationJob).findOneByOrFail({id:f.jobId})).toMatchObject({status:'PENDING',attempts:5,retirementVerifiedAt:null});
    expect(await jobs.recoverVerifiedStop(f.jobId)).toMatchObject({completedOperation:{operationId:f.operationId}});
  });
  it('rejects same-node different-incarnation claims and renewals after ownership changes', async () => {
    const f = await deletionFixture(false,false,false);
    const jobs = new ProxyJobStoreService(ds,ledger);
    const peer = new ProxyJobStoreService(ds,new SessionRuntimeAttemptService(ds));
    expect(await peer.claim(f.jobId,ownership.nodeId)).toBeNull();
    const lease = (await jobs.claim(f.jobId,ownership.nodeId))!;
    expect(lease).toBeTruthy();
    await jobs.renew(lease);
    await expect(peer.renew(lease)).rejects.toMatchObject({response:{code:'PROXY_JOB_LEASE_LOST'}});
    await ds.getRepository(Session).update(f.id,{claimedAt:new Date(Date.now()+10_000)});
    await expect(jobs.renew(lease)).rejects.toMatchObject({response:{code:'PROXY_JOB_LEASE_LOST'}});
  });

  it('rejects pinned STOP proof with a reference belonging to another attempt', async () => {
    const f = await deletionFixture(true);
    const wrong = 'baileys:' + randomUUID();
    await ds.getRepository(SessionRuntimeAttempt).update(f.attempt.id,{retirementReference:wrong});
    await ds.getRepository(ProxyReconfigurationJob).update(f.jobId,{retirementAttemptId:wrong});
    const jobs = new ProxyJobStoreService(ds,new SessionRuntimeAttemptService(ds));
    expect(await jobs.recoverVerifiedStop(f.jobId)).toBeNull();
    expect(await ds.getRepository(Proxy).findOneByOrFail({id:f.proxyId})).toMatchObject({status:'DELETING'});
  });

  async function deploy(sessionIds: string[]) {
    let verified = true;
    const context = {
      reserve: () => () => {},
      capture: () => ({
        runtime: {engine:'baileys', key:'fixture', runtimeKind:null, retirementKind:'baileys'},
        support: () => verified ? 'verified' : 'unknown',
      }),
      assertCurrent: () => {},
    } as unknown as ProxyAllocationContextService;
    const registry = new ProxyRegistryService(ds, new ProxySecretService(new ConfigService()));
    const target = await registry.create({name:'fixture',scheme:'http',host:'fixture.invalid',port:8080,authMethod:'none'});
    await ds.getRepository(Proxy).update(target.id,{lastTestStatus:'SUCCEEDED',lastTestAt:new Date()});
    const changes = new ProxyReconfigurationService(ds, registry, context);
    const result = await changes.assign({actorId:'admin',scope:'deploy',proxyId:target.id,sessionIds,capacity:sessionIds.length});
    const routes = new ProxyResolverService(ds, registry, context, ledger);
    const jobs = new ProxyJobStoreService(ds, ledger, routes);
    return {context, target, result, routes, jobs, evidence:(value:boolean) => {verified=value;}};
  }

  it('isolates a failed sibling, blocks racing STOP and rejects inconsistent predecessor dates', async () => {
    const ids = [await session(), await session()];
    const attempts = [];
    for (const id of ids) {
      const attempt = await admit(id);
      await ledger.activate(attempt);
      attempts.push(attempt);
    }
    const {jobs, routes, result} = await deploy(ids);
    const queue = ds.getRepository(ProxyReconfigurationJob);
    for (const [index, first] of attempts.entries()) {
      const id = first.sessionId;
      const job = await queue.findOneByOrFail({sessionId:id});
      if (index === 1) await queue.update(job.id,{attempts:4});
      const lease = (await jobs.claim(job.id,ownership.nodeId))!;
      await jobs.bindRestartPredecessor(lease,id,first.id,'baileys:'+first.id);
      await retire(first);
      if (index === 1) {
        await ds.getRepository(SessionRuntimeAttempt).update(first.id,{retiredAt:new Date(1)});
        await expect(jobs.prepareRestart(lease,id)).rejects.toThrow();
        await jobs.retry(lease,'RETIREMENT_UNVERIFIED');
        await expect(admit(id)).rejects.toThrow();
        continue;
      }
      const [restart, stop] = await Promise.allSettled([
        jobs.prepareRestart(lease,id), ledger.requestStop(id,ownership.nodeId,true),
      ]);
      expect(stop.status).toBe('rejected');
      if (restart.status === 'rejected') throw restart.reason;
      const admission = restart.value;
      const next = await routes.admitRuntime(await routes.resolve(id,admission),ownership.nodeId,admission.replacementId);
      await ledger.activate(next.reservation!);
      await jobs.completeRestart(admission,id);
    }
    expect(await ds.getRepository(ProxyOperation).findOneByOrFail({id:result.response.id})).toMatchObject({status:'FAILED'});
    expect(await queue.findOneByOrFail({sessionId:ids[0]})).toMatchObject({status:'SUCCEEDED'});
    expect(await queue.findOneByOrFail({sessionId:ids[1]})).toMatchObject({status:'FAILED',retirementVerifiedAt:null});
    expect(await ds.getRepository(SessionRuntimeAttempt).countBy({state:'ACTIVE'})).toBe(1);
  });

  it('requires both an active replacement and current route evidence before committing a tracked restart', async () => {
    const id = await session();
    const first = await admit(id);
    await ledger.activate(first);
    const {context,target,result,routes,jobs,evidence} = await deploy([id]);
    const [job] = await jobs.due(ownership.nodeId);
    expect(job).toMatchObject({operationId:result.response.id, action:'RESTART_IF_RUNNING'});
    const lease = (await jobs.claim(job.id, ownership.nodeId))!;
    await jobs.bindRestartPredecessor(lease, id, first.id, `baileys:${first.id}`);
    await expect(jobs.prepareRestart(lease, id)).rejects.toThrow();
    await retire(first);
    const admission = await jobs.prepareRestart(lease, id);
    const route = await routes.resolve(id, admission);
    expect(route).toMatchObject({source:'managed', proxyId:target.id, network:{mode:'proxy',host:'fixture.invalid'}});
    const replacement = await routes.admitRuntime(route, ownership.nodeId, admission.replacementId);
    await expect(jobs.completeRestart(admission, id)).rejects.toThrow();
    await ledger.activate(replacement.reservation!);
    evidence(false);
    await expect(jobs.completeRestart(admission, id)).rejects.toThrow();
    await expect(routes.assertCurrent(replacement.route)).rejects.toThrow('PROXY_ROUTE_ATTEMPT_RETIRED');
    expect(await ds.getRepository(ProxyReconfigurationJob).findOneByOrFail({id:job.id}))
      .toMatchObject({status:'RUNNING',retirementVerifiedAt:null});
    // Simulate a lost completion after activation. Only the original local
    // engine may finish under a new worker lease, without a second launch.
    await ds.getRepository(ProxyReconfigurationJob).update(job.id, {leaseUntil:new Date(Date.now()-1000)});
    await expect(jobs.completeRestart(admission, id)).rejects.toThrow();
    evidence(true);
    const engine = {};
    const lifecycle = Object.setPrototypeOf({
      engines:{get:()=>engine,isLive:()=>true}, ownership, ownsSession:()=>ownership.owns(id),
      runtimeAttempts:ledger, proxyResolver:routes, trackedEngines:new WeakMap([[engine,replacement.reservation]]),
      replacementRoutes:new WeakMap([[engine,replacement.route]]), routeRetiredEngines:new WeakSet(),
      initializingSessions:new Set(),stoppingSessions:new Set(),
    }, SessionEngineLifecycle.prototype) as SessionEngineLifecycle;
    await expect(lifecycle.recoverProxyReplacement(id,{...lease,ownerClaimedAt:0})).rejects.toThrow();
    const sessions = {isProxyLifecycleBusy:()=>false, canReconcileIdleStop:()=>false,
      recoverProxyReplacement:lifecycle.recoverProxyReplacement.bind(lifecycle),
      captureProxyStop:jest.fn(), reconcileProxyRestart:jest.fn()};
    const worker = new ProxyReconcilerService(jobs,context,sessions as never,ownership,{record:jest.fn()} as never);
    await worker.tick();
    expect(sessions.captureProxyStop).not.toHaveBeenCalled();
    expect(sessions.reconcileProxyRestart).not.toHaveBeenCalled();
    await routes.assertCurrent(replacement.route);
    const registry = new ProxyRegistryService(ds,new ProxySecretService(new ConfigService()));
    expect(await registry.listAssignments()).toEqual([{sessionId:id,proxyId:target.id,runtimeActive:true}]);
    await ds.getRepository(Session).update(id,{leaseExpiresAt:new Date(1)});
    expect(await registry.listAssignments()).toEqual([{sessionId:id,proxyId:target.id,runtimeActive:false}]);
    expect(await ds.getRepository(ProxyOperation).findOneByOrFail({id:result.response.id})).toMatchObject({status:'COMPLETED'});
    expect(await ds.getRepository(SessionRuntimeAttempt).countBy({sessionId:id,state:'ACTIVE'})).toBe(1);
  });

  it('does not infer historical lineage and refuses downgrade while history exists', async () => {
    const id = randomUUID();
    await ds.getRepository(Session).insert({id,name:id,everStarted:null,phone:'123'});
    // Strict ownership rejects an unknown history before launch admission.
    expect(await ownership.claim(id)).toBe(false);
    expect(ownership.owns(id)).toBe(false);
    await expect(admit(id)).rejects.toThrow('PROXY_ROUTE_ATTEMPT_RETIRED');
    expect(await ledger.hasHistory(ds.manager,id)).toBe(false);
    expect(await ds.getRepository(Session).findOneByOrFail({id})).toMatchObject({everStarted:null,nodeId:null});
    expect(await ledger.hasRetiredLineage(ds.manager,id)).toBe(false);
    await admit(await session());
    await expect(ds.transaction(manager => new AddSessionRuntimeAttempts1789617600000().down(manager.queryRunner!))).rejects.toThrow('RUNTIME_ATTEMPT_HISTORY_PREVENTS_DOWNGRADE');
  });

  it('serializes restart operations, isolates a second session, and supports migration down/up', async () => {
    const a = await session();
    const b = await session();
    const owner = ownership.nodeId;
    const now = new Date();
    await ds.getRepository(Session).update(a, { nodeId: owner, claimedAt: now, leaseExpiresAt: new Date(now.getTime() + 60_000), status: SessionStatus.READY });
    let currentA = await admit(a);
    await ledger.activate(currentA);
    const predB = await admit(b);
    await ledger.activate(predB);

    const restartService = new SessionRestartService(
      ds,
      {
        restartTarget: (id: string) => id === a ? currentA : undefined,
        isProxyLifecycleBusy: () => false,
        restartOwned: jest.fn(async (id: string, _pred: string, _g: number, _v: number, retired: () => Promise<void>, verifying?: () => Promise<void>) => {
          await retire(currentA);
          await verifying?.();
          await retired();
          currentA = await admit(id);
          await ledger.activate(currentA);
        }),
      } as never,
      { logInfo: jest.fn().mockResolvedValue(undefined) } as never,
    );

    const review = await restartService.review(a, 'admin-1');
    const req1 = randomUUID();
    const req2 = randomUUID();
    const outcomes = await Promise.allSettled([
      restartService.submit(a, 'admin-1', { requestId: req1, revision: review.revision! }),
      restartService.submit(a, 'admin-1', { requestId: req2, revision: review.revision! }),
    ]);
    expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter(o => o.status === 'rejected')).toHaveLength(1);
    expect(await ds.getRepository(SessionRuntimeAttempt).countBy({ sessionId: b, state: 'ACTIVE' })).toBe(1);

    const winningId = outcomes[0].status === 'fulfilled' ? req1 : req2;
    for (let i = 0; i < 40; i++) {
      if (!(await restartService.read(a, winningId)).active) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await ds.transaction(m => new AddSessionRestarts1798048000000().down(m.queryRunner!));
    await ds.transaction(m => new AddSessionRestarts1798048000000().up(m.queryRunner!));
    expect(await ds.getRepository(SessionRestartOperation).count()).toBe(0);
  });

  it('retires only a matching direct pre-launch reservation and permits another admission', async () => {
    const sessionId = await session();
    const original = await admit(sessionId);
    const attempt = {...original, kind:'chromium-direct' as const};
    const attempts = ds.getRepository(SessionRuntimeAttempt);
    await attempts.update(attempt.id, {runtimeKind:attempt.kind});
    const proof = 'chromium-direct-unlaunched:' + attempt.id;
    await expect(ledger.beginRetirement(attempt, 'chromium-direct-unlaunched:' + randomUUID())).rejects.toThrow();
    await ledger.beginRetirement(attempt,proof);
    await ledger.finishRetirement(attempt,proof);
    await ownership.release(sessionId);
    expect(await ownership.claim(sessionId)).toBe(true);
    const replacement = await admit(sessionId);
    await ledger.activate(replacement);
    await attempts.update(replacement.id, {runtimeKind:attempt.kind});
    await expect(ledger.beginRetirement({...replacement,kind:attempt.kind},
      'chromium-direct-unlaunched:' + replacement.id)).rejects.toThrow();
    expect(await attempts.countBy({sessionId,state:'ACTIVE'})).toBe(1);
  });

  it('recovers a stopped same-node reservation only on explicit reconnect and fences competing starts', async () => {
    const id = randomUUID(), incarnation = randomUUID(), attemptId = randomUUID();
    const ownerId = 'runtime:' + incarnation;
    const repo = ds.getRepository(Session);
    const attempts = ds.getRepository(SessionRuntimeAttempt);
    await repo.insert({id, name:id, phone:'123', status:SessionStatus.FAILED, lifecycleIntent:'STOP',
      everStarted:true, lifecycleGeneration:3, proxyConfigVersion:0, nodeId:ownerId,
      claimedAt:new Date(Date.now()-120000), leaseExpiresAt:new Date(Date.now()-50000)});
    await attempts.insert({id:attemptId, sessionId:id, ownerId, incarnation, lifecycleGeneration:2,
      proxyConfigVersion:0, runtimeKind:'chromium-direct', providerFingerprint:'local',
      retirementKind:'chromium-direct', state:'RESERVED', retirementReference:null,
      reservedAt:new Date(Date.now()-100000), retiredAt:null});
    const env = jest.replaceProperty(process, 'env', { ...process.env, SESSION_RECOVERY_MODE:'local-single-node' });
    const probe = jest.fn().mockResolvedValue({verdict:'NO_BROWSER_OWNER_DEAD', profilePresent:true,
      ownerAlive:false,browserRunning:false,browserCount:0});
    const recovery = new SessionCrashRecovery(repo, ownership.nodeId, probe);
    try {
      expect(await recovery.recover(id)).toBe('RUNTIME_UNVERIFIED');
      expect(probe).not.toHaveBeenCalled();
      for (const mismatch of [{lifecycleGeneration:1}, {proxyConfigVersion:1}, {ownerId:'runtime:'+randomUUID()}]) {
        await attempts.update(attemptId, mismatch);
        expect((await recovery.review(id,'admin')).eligible).toBe(false);
        await attempts.update(attemptId, {lifecycleGeneration:2,proxyConfigVersion:0,ownerId});
      }
      const review = await recovery.review(id,'admin');
      expect(review).toMatchObject({eligible:true,canReconnect:true,stopped:true});
      const command = {requestId:randomUUID(),revision:review.revision!};
      expect((await recovery.review(id,'admin',command)).eligible).toBe(false);
      expect((await attempts.findOneByOrFail({id:attemptId})).state).toBe('RESERVED');
      const explicit = {...command,reconnect:true as const};
      expect((await recovery.review(id,'admin',explicit)).result).toBe('RECOVERED');
      expect(await recovery.review(id,'admin',explicit)).toMatchObject({replayed:true});
      expect(await repo.findOneByOrFail({id})).toMatchObject({lifecycleIntent:'STOP',lifecycleGeneration:3,
        status:SessionStatus.DISCONNECTED,phone:'123',nodeId:null});
      expect((await recovery.review(id,'admin')).canReconnect).toBe(true);
      expect(await ownership.claim(id)).toBe(true);
      const other = new SessionOwnershipService(repo,undefined,new SessionRuntimeAttemptService(ds));
      expect(await other.claim(id)).toBe(false);
      await resolver.prepareUserStart(id, ownership.nodeId);
      expect(await resolver.resolve(id)).toMatchObject({lifecycleIntent:'RUN',lifecycleGeneration:4});
    } finally { env.restore(); }
  });

  it('recovers an unbound same-node chromium-direct attempt only when owner is dead and no browser runs', async () => {
    const id = randomUUID();
    const oldOwner = 'runtime:' + randomUUID();
    const oldIncarnation = oldOwner.slice(8);
    const attemptId = randomUUID();
    const now = new Date();
    const oldClaim = new Date(now.getTime() - 120_000);
    const expiredLease = new Date(now.getTime() - 60_000);
    const sessionName = 'local-' + id.slice(0, 8);
    await ds.getRepository(Session).insert({
      id,
      name: sessionName,
      status: SessionStatus.READY,
      phone: '201100000000',
      everStarted: true,
      lifecycleIntent: 'RUN',
      lifecycleGeneration: 1,
      proxyConfigVersion: 1,
      nodeId: oldOwner,
      claimedAt: oldClaim,
      leaseExpiresAt: expiredLease,
    });
    await ds.getRepository(SessionRuntimeAttempt).insert({
      id: attemptId,
      sessionId: id,
      ownerId: oldOwner,
      incarnation: oldIncarnation,
      lifecycleGeneration: 1,
      proxyConfigVersion: 1,
      runtimeKind: 'chromium-direct',
      providerFingerprint: 'fp-local',
      retirementKind: 'chromium-direct',
      retirementReference: null,
      state: 'ACTIVE',
      reservedAt: new Date(oldClaim.getTime() + 1000),
      retiredAt: null,
    });

    const probe = jest.fn();
    const env = jest.replaceProperty(process, 'env', { ...process.env, SESSION_RECOVERY_MODE: 'local-single-node' });
    const recovery = new SessionCrashRecovery(ds.getRepository(Session), ownership.nodeId, probe);
    try {
      // Automatic scan never recovers via local-single-node.
      probe.mockResolvedValue({ verdict: 'NO_BROWSER_OWNER_DEAD', profilePresent: true, ownerAlive: false, browserRunning: false, browserCount: 0 });
      expect(await recovery.recover(id)).toBe('RUNTIME_UNVERIFIED');

      // Orphan browser / live owner / unknown stay blocked.
      for (const verdict of ['ORPHAN_BROWSER_ALIVE', 'LIVE_OWNER_OR_BROWSER', 'UNKNOWN_UNVERIFIED'] as const) {
        probe.mockResolvedValue({ verdict, profilePresent: true, ownerAlive: false, browserRunning: verdict !== 'UNKNOWN_UNVERIFIED', browserCount: verdict === 'ORPHAN_BROWSER_ALIVE' ? 1 : 0 });
        const blocked = await recovery.review(id, 'admin-1');
        expect(blocked).toMatchObject({ eligible: false, result: 'RUNTIME_UNVERIFIED', localProbe: { verdict } });
      }

      // Clean review -> flip to orphan before POST -> must reject with 409 and keep attempt ACTIVE.
      probe.mockResolvedValue({ verdict: 'NO_BROWSER_OWNER_DEAD', profilePresent: true, ownerAlive: false, browserRunning: false, browserCount: 0 });
      const review = await recovery.review(id, 'admin-1');
      expect(review.eligible).toBe(true);
      expect(review.revision).toBeDefined();
      probe.mockResolvedValue({ verdict: 'ORPHAN_BROWSER_ALIVE', profilePresent: true, ownerAlive: false, browserRunning: true, browserCount: 1 });
      await expect(recovery.review(id, 'admin-1', { requestId: randomUUID(), revision: review.revision! })).resolves.toMatchObject({ result: 'RUNTIME_UNVERIFIED', eligible: false });
      expect((await ds.getRepository(SessionRuntimeAttempt).findOneByOrFail({ id: attemptId })).state).toBe('ACTIVE');

      // NODE_URL disables local-single-node even with clean probe.
      process.env.NODE_URL = 'http://peer.internal';
      probe.mockResolvedValue({ verdict: 'NO_BROWSER_OWNER_DEAD', profilePresent: true, ownerAlive: false, browserRunning: false, browserCount: 0 });
      expect((await recovery.review(id, 'admin-1')).eligible).toBe(false);
      delete process.env.NODE_URL;

      // Clean GET + POST retires attempt with chromium-direct-local:<requestId>, preserves phone & RUN, allows single claim.
      const requestId = randomUUID();
      const recovered = await recovery.review(id, 'admin-1', { requestId, revision: review.revision! });
      expect(recovered).toMatchObject({ result: 'RECOVERED', operationId: requestId, status: SessionStatus.DISCONNECTED });
      const retired = await ds.getRepository(SessionRuntimeAttempt).findOneByOrFail({ id: attemptId });
      expect(retired.state).toBe('RETIRED');
      expect(retired.retirementReference).toBe(`chromium-direct-local:${requestId}`);
      expect(await ds.getRepository(Session).findOneByOrFail({ id })).toMatchObject({
        name: sessionName, phone: '201100000000', lifecycleIntent: 'RUN', nodeId: null, status: SessionStatus.DISCONNECTED,
      });
      const op = await ds.getRepository(RecoveryOperation).findOneByOrFail({ requestId });
      expect(JSON.parse(op.evidence)).toMatchObject({ source: 'same_node_verified', verdict: 'NO_BROWSER_OWNER_DEAD', browserRunning: false });
      expect(await recovery.review(id, 'admin-1', { requestId, revision: review.revision! })).toMatchObject({ result: 'RECOVERED', replayed: true });
      expect(await ownership.claim(id)).toBe(true);
    } finally {
      env.restore();
    }
  });

  it('clears a missing-profile session to STOP and lets single-node deletion remove retired prior-incarnation history', async () => {
    const id = randomUUID();
    const oldOwner = 'runtime:' + randomUUID();
    const oldIncarnation = oldOwner.slice(8);
    const attemptId = randomUUID();
    const now = new Date();
    const oldClaim = new Date(now.getTime() - 120_000);
    const name = 'missing-' + id.slice(0, 8);
    await ds.getRepository(Session).insert({
      id, name, status: SessionStatus.READY, phone: '201100000001', everStarted: true,
      lifecycleIntent: 'RUN', lifecycleGeneration: 1, proxyConfigVersion: 1,
      nodeId: oldOwner, claimedAt: oldClaim, leaseExpiresAt: new Date(now.getTime() - 60_000),
    });
    await ds.getRepository(SessionRuntimeAttempt).insert({
      id: attemptId, sessionId: id, ownerId: oldOwner, incarnation: oldIncarnation,
      lifecycleGeneration: 1, proxyConfigVersion: 1, runtimeKind: 'chromium-direct',
      providerFingerprint: 'fp-missing', retirementKind: 'chromium-direct', retirementReference: null,
      state: 'ACTIVE', reservedAt: new Date(oldClaim.getTime() + 1000), retiredAt: null,
    });
    const probe = jest.fn().mockResolvedValue({
      verdict: 'PROFILE_MISSING_OWNER_DEAD', profilePresent: false, ownerAlive: false, browserRunning: false, browserCount: 0,
    });
    const env = jest.replaceProperty(process, 'env', { ...process.env, SESSION_RECOVERY_MODE: 'local-single-node' });
    const recovery = new SessionCrashRecovery(ds.getRepository(Session), ownership.nodeId, probe);
    try {
      const review = await recovery.review(id, 'admin-1');
      expect(review).toMatchObject({ eligible: true, localProbe: { verdict: 'PROFILE_MISSING_OWNER_DEAD' } });
      const reqId = randomUUID();
      const cleared = await recovery.review(id, 'admin-1', { requestId: reqId, revision: review.revision! });
      expect(cleared).toMatchObject({ result: 'RECOVERED', status: SessionStatus.DISCONNECTED, localProbe: { verdict: 'PROFILE_MISSING_OWNER_DEAD' } });
      expect(await ds.getRepository(Session).findOneByOrFail({ id })).toMatchObject({
        lifecycleIntent: 'STOP', status: SessionStatus.DISCONNECTED, nodeId: null,
      });

      // Default strict deletion still rejects prior incarnation history; single-node opt-in allows it once retired.
      await expect(new DurableSessionDeletion(ds, ownership.nodeId, false, false).reserve(id, name)).rejects.toMatchObject({
        response: { code: 'SESSION_CREDENTIAL_LOCATION_UNVERIFIED' },
      });
      const held = await new DurableSessionDeletion(ds, ownership.nodeId, false, true).reserve(id, name);
      await withProxyMutationTransaction(ds, async manager => {
        const current = await new DurableSessionDeletion(ds, ownership.nodeId, false, true).assertCurrent(manager, held);
        await manager.remove(current);
      });
      expect(await ds.getRepository(Session).findOneBy({ id })).toBeNull();
    } finally {
      env.restore();
    }
  });

  it('lets manual local-single-node review probe an unexpired prior runtime lease while keeping automatic recovery fenced', async () => {
    const id = randomUUID();
    const oldOwner = 'runtime:' + randomUUID();
    const oldIncarnation = oldOwner.slice(8);
    const attemptId = randomUUID();
    const now = new Date();
    const claim = new Date(now.getTime() - 10_000);
    const unexpiredLease = new Date(now.getTime() + 50_000);
    const sessionName = 'unexpired-' + id.slice(0, 8);
    await ds.getRepository(Session).insert({
      id,
      name: sessionName,
      status: SessionStatus.READY,
      phone: '201100000002',
      everStarted: true,
      lifecycleIntent: 'RUN',
      lifecycleGeneration: 1,
      proxyConfigVersion: 1,
      nodeId: oldOwner,
      nodeUrl: null,
      claimedAt: claim,
      leaseExpiresAt: unexpiredLease,
    });
    await ds.getRepository(SessionRuntimeAttempt).insert({
      id: attemptId,
      sessionId: id,
      ownerId: oldOwner,
      incarnation: oldIncarnation,
      lifecycleGeneration: 1,
      proxyConfigVersion: 1,
      runtimeKind: 'chromium-direct',
      providerFingerprint: 'fp-unexpired',
      retirementKind: 'chromium-direct',
      retirementReference: null,
      state: 'ACTIVE',
      reservedAt: new Date(claim.getTime() + 1000),
      retiredAt: null,
    });
    const probe = jest.fn();
    const env = jest.replaceProperty(process, 'env', { ...process.env, SESSION_RECOVERY_MODE: 'local-single-node' });
    const recovery = new SessionCrashRecovery(ds.getRepository(Session), ownership.nodeId, probe);
    try {
      // Automatic recovery still fences unexpired leases without probing.
      expect(await recovery.recover(id)).toBe('OWNER_FENCED');
      expect(probe).not.toHaveBeenCalled();

      // Live owner still blocks manual review immediately.
      probe.mockResolvedValueOnce({
        verdict: 'LIVE_OWNER_OR_BROWSER',
        profilePresent: true,
        ownerAlive: true,
        browserRunning: true,
        browserCount: 1,
      });
      await expect(recovery.review(id, 'admin-1')).resolves.toMatchObject({
        eligible: false,
        result: 'RUNTIME_UNVERIFIED',
        localProbe: { verdict: 'LIVE_OWNER_OR_BROWSER' },
      });

      // Dead owner + no browser becomes eligible immediately without waiting for TTL expiry.
      probe.mockResolvedValueOnce({
        verdict: 'NO_BROWSER_OWNER_DEAD',
        profilePresent: true,
        ownerAlive: false,
        browserRunning: false,
        browserCount: 0,
      });
      const review = await recovery.review(id, 'admin-1');
      expect(review).toMatchObject({ eligible: true, canReconnect: true, revision: expect.any(String) });

      // NODE_URL re-enables the lease fence immediately.
      process.env.NODE_URL = 'http://peer.internal';
      await expect(recovery.review(id, 'admin-1')).resolves.toMatchObject({
        eligible: false,
        result: 'OWNER_FENCED',
      });
    } finally {
      env.restore();
    }
  });
});
