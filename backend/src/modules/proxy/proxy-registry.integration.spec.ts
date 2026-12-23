import { DataSource } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { Proxy } from './entities/proxy.entity';
import { Session } from '../session/entities/session.entity';
import { ProxyRegistryService } from './proxy-registry.service';
import { ProxySecretService } from './proxy-secret.service';
import { ProxyTestService, ProxyProbeLimiter } from './proxy-test.service';
import { AddManagedProxyFoundation1789614000000 } from '../../database/migrations/1789614000000-AddManagedProxyFoundation';
import * as transport from './proxy-probe.transport';

describe('proxy registry / migrated SQLite schema', () => {
  let ds: DataSource;
  let registry: ProxyRegistryService;
  let tests: ProxyTestService;
  let config: ConfigService;
  const credentials = {username:'fixture',password:'fixture-password'};
  const body = {name:' fixture ',scheme:'http' as const,host:'EXAMPLE.org.',port:8080,authMethod:'username-password' as const,...credentials};
  beforeEach(async () => {
    ds = await new DataSource({type:'better-sqlite3',database:':memory:',entities:[Proxy,Session],synchronize:false}).initialize();
    await ds.query('CREATE TABLE sessions (id varchar PRIMARY KEY NOT NULL, name text UNIQUE NOT NULL, "proxyUrl" text, "proxyType" text)');
    await ds.transaction(manager => new AddManagedProxyFoundation1789614000000().up(manager.queryRunner!));
    config = new ConfigService({PROXY_SECRET_ACTIVE_KEY_ID:'fixture',PROXY_SECRET_KEYS_JSON:JSON.stringify({fixture:Buffer.alloc(32,7).toString('base64')}),PROXY_TEST_EGRESS_URL:'https://egress.example/ip'});
    registry = new ProxyRegistryService(ds,new ProxySecretService(config)); tests = new ProxyTestService(ds,registry,config);
  });
  afterEach(async () => { jest.restoreAllMocks(); if (ds?.isInitialized) await ds.destroy(); });
  it('creates SAVED, encrypts credentials and counts assignments without exposing ciphertext', async () => {
    const dto = await registry.create(body);
    expect(dto).toMatchObject({name:'fixture',host:'example.org',status:'SAVED',capacity:null,assignedCount:0,authenticationConfigured:true});
    const raw = await registry.load(ds.manager,dto.id,true);
    expect(raw.secretEncrypted).not.toContain(credentials.password);
    expect(registry.network(raw).authentication).toEqual(credentials);
    expect((await registry.load(ds.manager,dto.id)).secretEncrypted).toBeUndefined();
    const assignedId = randomUUID();
    await ds.query('INSERT INTO sessions (id,name,"assignedProxyId") VALUES (?,?,?)',[assignedId,'fixture-session',dto.id]);
    await ds.query('INSERT INTO sessions (id,name,"proxyUrl") VALUES (?,?,?)',[randomUUID(),'legacy-session','http://fixture:fixture-password@proxy.example:8080']);
    expect(await registry.listAssignments()).toEqual([{sessionId:assignedId,proxyId:dto.id}]);
    expect(await registry.list()).toEqual([expect.objectContaining({id:dto.id,assignedCount:1})]);
    expect(JSON.stringify(await registry.list())).not.toContain(raw.secretEncrypted!);
    expect(JSON.stringify(dto)).not.toContain(credentials.password);
    await expect(registry.update(dto.id,{host:'another.example'})).rejects.toMatchObject({response:{code:'RECONCILIATION_NOT_ENABLED'}});
    await expect(registry.update(dto.id,{name:'renamed'})).resolves.toMatchObject({name:'renamed'});
    expect((await registry.load(ds.manager,dto.id)).configRevision).toBe(0);
  });
  it('replaces/removes secret and invalidates stale test metadata only on route changes', async () => {
    const dto = await registry.create(body);
    await ds.getRepository(Proxy).update(dto.id,{lastTestStatus:'SUCCEEDED',lastExitIp:'1.1.1.1'});
    await registry.update(dto.id,{name:'renamed'});
    expect((await registry.load(ds.manager,dto.id)).lastTestStatus).toBe('SUCCEEDED');
    await registry.update(dto.id,{secretAction:'replace',username:'new',password:'new-password'});
    let raw = await registry.load(ds.manager,dto.id,true);
    expect(raw).toMatchObject({configRevision:1,lastTestStatus:null,lastExitIp:null});
    expect(registry.network(raw).authentication).toEqual({username:'new',password:'new-password'});
    await registry.update(dto.id,{secretAction:'remove'});
    raw = await registry.load(ds.manager,dto.id,true);
    expect(raw).toMatchObject({configRevision:2,authMethod:'none',secretEncrypted:null});
    expect(await ds.query('SELECT * FROM sessions')).toEqual([]);
  });
  it.each(['http','https','socks4','socks5'] as const)('allows a custom public port for %s without enabling internal addresses',async scheme=>{
    const dto = await registry.create({scheme,host:'proxy.example',port:54989,name:'custom',authMethod:'none'});
    const probe = jest.spyOn(transport,'probeProxy').mockResolvedValue({ok:true,ip:'1.1.1.1',latencyMs:7});
    const service = new ProxyTestService(ds,registry,new ConfigService({
      PROXY_TEST_TIMEOUT_MS:'45000',PROXY_TEST_ALLOWED_PORTS:'public',PROXY_TEST_ALLOWED_INTERNAL_IPS:'10.0.0.1',PROXY_TEST_EGRESS_URL:'https://egress.example/ip'}));
    await expect(service.test(dto.id,'actor')).resolves.toMatchObject({ok:true});
    expect(probe).toHaveBeenCalledWith(expect.objectContaining({protocol:scheme,port:54989}),expect.any(URL),new Set(),45000);
  });
  it.each(['RESTRICTED','EGRESS_DENIED','OFFLINE','CERTIFICATE','CONNECT_TIMEOUT'] as const)('keeps %s visible after reloading without verifying egress',async code=>{
    const saved=await registry.create({scheme:'http',host:'proxy.example',port:3128,name:'fixture',authMethod:'none'});
    jest.spyOn(transport,'probeProxy').mockResolvedValue({ok:false,code,latencyMs:123});
    const service=new ProxyTestService(ds,registry,new ConfigService({PROXY_TEST_EGRESS_URL:'https://egress.example/ip'}));
    await service.test(saved.id,'actor');
    expect((await registry.list())[0]).toMatchObject({lastTestStatus:code,lastExitIp:null,testCurrent:false});
  });
  it('keeps destination checks separate from the exit test and invalidates them on edits',async()=>{
    const saved=await registry.create(body);
    jest.spyOn(transport,'probeProxy').mockResolvedValue({ok:false,code:'TUNNEL_TIMEOUT',latencyMs:50000});
    jest.spyOn(transport,'probeDestination').mockImplementation(async (_,host)=>({host,httpStatus:200,latencyMs:500}));
    const service=new ProxyTestService(ds,registry,new ConfigService({PROXY_TEST_EGRESS_URL:'https://egress.example/ip',PROXY_TEST_DESTINATIONS_ENABLED:'true'}));
    const result=await service.test(saved.id,'actor');
    expect(result.destinations?.map(d=>d.host)).toEqual(['google.com','web.whatsapp.com']);
    expect((await registry.list())[0]).toMatchObject({destinations:result.destinations,testCurrent:false,connectionCurrent:true});
    await registry.update(saved.id,{port:3129});
    expect((await registry.list())[0].destinations).toBeUndefined();
  });
  it('strips internal failure reasons from probe responses and cached diagnostics',async()=>{
    const saved=await registry.create(body);
    jest.spyOn(transport,'probeProxy').mockResolvedValue({ok:false,code:'TUNNEL_REFUSED',reason:'ECONNRESET',latencyMs:19334});
    jest.spyOn(transport,'probeDestination').mockImplementation(async (_,host)=>({host,code:'TUNNEL_REFUSED',reason:'HTTP_502',latencyMs:250}));
    const service=new ProxyTestService(ds,registry,new ConfigService({PROXY_TEST_EGRESS_URL:'https://egress.example/ip',PROXY_TEST_DESTINATIONS_ENABLED:'true'}));
    const result=await service.test(saved.id,'actor');
    expect(result).toMatchObject({ok:false,code:'TUNNEL_REFUSED',latencyMs:19334});
    expect('reason' in result).toBe(false);
    expect(result.destinations?.every(d=>!('reason' in d))).toBe(true);
    expect((await registry.list())[0].destinations?.every(d=>!('reason' in d))).toBe(true);
  });
  it('gives accurate retry delays while preserving per-actor quotas', () => {
    const limiter=new ProxyProbeLimiter();
    limiter.acquire('admin','a',0)();
    expect(()=>limiter.acquire('admin','a',500)).toThrow(expect.objectContaining({response:expect.objectContaining({retryAfterSeconds:3})}));
    limiter.acquire('admin','a',3000)();
    for(const id of ['b','c','d']) limiter.acquire('admin',id,4000)();
    expect(()=>limiter.acquire('admin','e',5000)).toThrow(expect.objectContaining({response:expect.objectContaining({retryAfterSeconds:55})}));
    limiter.acquire('admin','e',60000)();
  });
  it('preserves explicit port restrictions with a distinct result',async()=>{
    const dto = await registry.create({...body,port:54989});
    const probe = jest.spyOn(transport,'probeProxy');
    await expect(tests.test(dto.id,'actor')).resolves.toMatchObject({ok:false,code:'PORT_BLOCKED'});
    expect(probe).not.toHaveBeenCalled();
    expect((await registry.list())[0]).toMatchObject({lastTestStatus:'PORT_BLOCKED',testCurrent:false});
  });

  it('records safe probe results without assignment or deployment', async () => {
    const dto = await registry.create(body);
    jest.spyOn(transport,'probeProxy').mockResolvedValue({ok:true,ip:'1.1.1.1',latencyMs:25});
    expect(await tests.test(dto.id,'actor')).toMatchObject({ok:true,ip:'1.1.1.1',latencyMs:25});
    expect(await registry.list()).toEqual([expect.objectContaining({lastTestStatus:'SUCCEEDED',lastExitIp:'1.1.1.1',status:'SAVED',assignedCount:0,capacity:null})]);
    expect(await ds.query('SELECT * FROM sessions')).toEqual([]);
    expect(await ds.query('SELECT * FROM proxy_reconfiguration_jobs')).toEqual([]);
  });
  it('discards a result from an older route revision', async () => {
    const dto = await registry.create(body);
    jest.spyOn(transport,'probeProxy').mockImplementation(async () => {
      await registry.update(dto.id,{host:'changed.example'});
      return {ok:true,ip:'1.1.1.1',latencyMs:25};
    });
    await expect(tests.test(dto.id,'actor')).rejects.toMatchObject({response:{code:'PROXY_TEST_STALE'}});
    expect((await registry.load(ds.manager,dto.id)).lastTestStatus).toBeNull();
  });
  it('blocks a deleting proxy and handles missing keys without disclosing credentials', async () => {
    const dto = await registry.create(body);
    await ds.getRepository(Proxy).update(dto.id,{status:'DELETING'});
    await expect(registry.update(dto.id,{name:'new'})).rejects.toMatchObject({response:{code:'PROXY_DELETING'}});
    await expect(tests.test(dto.id,'actor')).rejects.toMatchObject({response:{code:'PROXY_DELETING'}});
    expect(() => new ProxyRegistryService(ds,new ProxySecretService(new ConfigService({}))).network({ ...({} as Proxy), id:dto.id,authMethod:'username-password',secretEncrypted:'invalid' })).toThrow('PROXY_SECRET_UNAVAILABLE');
  });
});
