import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { loadDataEntities } from '../../database/data-entities';
import { exportPortableBackup, restorePortableBackup, reprovisionPortableProxy, exportPortableProxySecret,
  validatePortableProxySecret } from './proxy-backup-v2';
import { openAuthBackup, sealAuthBackup } from '../../database/authenticated-backup-file';
import { Proxy } from '../proxy/entities/proxy.entity';
import { ProxyBackupHistory } from '../proxy/entities/proxy-backup-history.entity';
import { Session } from '../session/entities/session.entity';
import { encryptProxySecret, decryptProxySecret } from '../proxy/proxy-secret.service';

// Full-chain SQLite integration: source-only delivery harness does not execute this suite.
const confirmation='OFFLINE_ALL_WRITERS_AND_RUNTIME_OWNERS_STOPPED';
const migrationsDir=join(__dirname,'../../database/migrations');
const migrations=readdirSync(migrationsDir).filter(f=>f.endsWith('.ts')&&!f.endsWith('.spec.ts')).sort().map(f=>{
  const values=Object.values(require(join(migrationsDir,f)) as Record<string,unknown>);
  const migration=values.find(v=>typeof v==='function' && !!(v as {prototype?:{up?:unknown}}).prototype?.up);
  if (typeof migration!=='function') throw new Error('Migration class missing');
  return migration;
});
const ring={active:'fixture',keys:new Map([['fixture',Buffer.alloc(32,17)]])};
const sqliteOnly=process.env.DATABASE_TYPE==='postgres'?describe.skip:describe;
sqliteOnly('offline portable proxy backup on the complete migrated data connection',()=>{
  let source:DataSource,target:DataSource;
  async function database():Promise<DataSource>{
    const db=new DataSource({type:'better-sqlite3',database:':memory:',entities:loadDataEntities(),migrations,synchronize:false,logging:false});
    await db.initialize();
    try { await db.runMigrations({transaction:'all'}); return db; }
    catch(error){await db.destroy();throw error;}
  }
  beforeEach(async()=>{source=await database();target=await database();});
  afterEach(async()=>{if(source?.isInitialized)await source.destroy();if(target?.isInitialized)await target.destroy();});
  async function fixture(){
    const proxyId=randomUUID(),sessionId=randomUUID(),tenantId=randomUUID(),legacyId=randomUUID();
    await source.getRepository(Proxy).insert({id:proxyId,name:'fixture',scheme:'http',host:'proxy.invalid',port:8080,
      authMethod:'username-password',secretEncrypted:encryptProxySecret(ring,proxyId,{username:'fixture-user',password:'fixture-pass'}),
      status:'DEPLOYED',capacity:2,deployedAt:new Date()});
    await source.getRepository(Session).insert({id:sessionId,name:sessionId,assignedProxyId:proxyId,ownerTeamLeaderId:tenantId,proxyConfigVersion:1,everStarted:false});
    await source.getRepository(Session).insert({id:legacyId,name:legacyId,proxyUrl:'http://fixture-user:fixture-pass@legacy.invalid:8080',proxyType:'http',everStarted:false});
    return {proxyId,sessionId,tenantId,legacyId};
  }
  it('roundtrips the real schema, preserves safe identity and archives legacy route without authorization',async()=>{
    const f=await fixture(); const backup=await exportPortableBackup(source,confirmation);
    expect(JSON.stringify(backup)).not.toContain('fixture-pass');
    await restorePortableBackup(target,confirmation,JSON.parse(JSON.stringify(backup)));
    expect(await target.getRepository(Session).findOneByOrFail({id:f.sessionId})).toMatchObject({assignedProxyId:f.proxyId,ownerTeamLeaderId:f.tenantId,lifecycleIntent:'STOP',everStarted:null,nodeId:null});
    expect(await target.getRepository(Session).findOneByOrFail({id:f.legacyId})).toMatchObject({proxyUrl:null,legacyProxySecretRequired:true,lifecycleIntent:'STOP'});
    expect(await target.getRepository(ProxyBackupHistory).count()).toBe(1);
    await reprovisionPortableProxy(target,confirmation,f.proxyId,{username:'replacement',password:'replacement'},ring);
    const rows=await target.query('SELECT "secretEncrypted", "secretRequired" FROM proxies WHERE id=?',[f.proxyId]);
    expect(decryptProxySecret(ring,f.proxyId,rows[0].secretEncrypted)).toMatchObject({username:'replacement'});
    expect(rows[0].secretRequired).toBe(0);
    await expect(restorePortableBackup(target,confirmation,backup)).rejects.toThrow('PROXY_BACKUP_TARGET_NOT_EMPTY');
  });
  it('rejects source claims and malformed assignment without changing target rows',async()=>{
    const f=await fixture(); await source.getRepository(Session).update(f.sessionId,{nodeId:'foreign-node'});
    await expect(exportPortableBackup(source,confirmation)).rejects.toThrow('PROXY_BACKUP_RUNTIME_NOT_QUIESCENT');
    await source.getRepository(Session).update(f.sessionId,{nodeId:null});
    const backup=await exportPortableBackup(source,confirmation);backup.tables.sessions.find(r=>r.id===f.sessionId)!.assignedProxyId=randomUUID();
    await expect(restorePortableBackup(target,confirmation,backup)).rejects.toThrow();
    expect(await target.getRepository(Session).count()).toBe(0);
    expect(await target.getRepository(Proxy).count()).toBe(0);
  });
  it('reprovisions a separately sealed credential only onto its original route and revision', async () => {
    const { proxyId } = await fixture();
    const backup = await exportPortableBackup(source, confirmation);
    await restorePortableBackup(target, confirmation, backup);
    const secret = await exportPortableProxySecret(source, confirmation, proxyId, ring);
    const backupKey = Buffer.alloc(32, 18);
    const sealed = sealAuthBackup(Buffer.from(JSON.stringify(secret)), backupKey);
    expect(sealed.includes(Buffer.from('fixture-pass'))).toBe(false);
    const validated = validatePortableProxySecret(JSON.parse(openAuthBackup(sealed, backupKey).toString('utf8')));
    const targetRing = { active: 'rotated', keys: new Map([['rotated', Buffer.alloc(32, 19)]]) };
    await expect(reprovisionPortableProxy(target, confirmation, proxyId, validated.auth, targetRing,
      { ...validated, port: validated.port + 1 })).rejects.toThrow('PROXY_BACKUP_PROXY_SECRET_ROUTE_MISMATCH');
    const [before] = await target.query('SELECT "secretEncrypted" FROM proxies WHERE id=?', [proxyId]);
    expect(before.secretEncrypted).toBeNull();
    await reprovisionPortableProxy(target, confirmation, proxyId, validated.auth, targetRing, validated);
    const [row] = await target.query('SELECT "secretEncrypted" FROM proxies WHERE id=?', [proxyId]);
    expect(decryptProxySecret(targetRing, proxyId, row.secretEncrypted)).toEqual(validated.auth);
  });
});
