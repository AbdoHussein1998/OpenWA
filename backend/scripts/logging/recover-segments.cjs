// Offline operator utility. Requires the compiled Phase 6 logging module.
const fs=require('node:fs/promises');
const path=require('node:path');
async function main(){
 const [flag, modulePath, spool, ...names]=process.argv.slice(2);
 if(flag!=='--all-writers-stopped'||!modulePath||!spool||!names.length) throw Error('Usage: node scripts/logging/recover-segments.cjs --all-writers-stopped <compiled-log-segment-recovery.js> <spool-directory> <open-or-quarantine-filename> [...]');
 const moduleFile=path.resolve(modulePath), dir=path.resolve(spool);
 const recovery=require(moduleFile), segments=require(path.join(path.dirname(moduleFile),'log-segment.manager.js'));
 const settings=require(path.join(path.dirname(moduleFile),'logging-settings.js')).getArchiveSettings();
 const {sampleDisk,admission}=require(path.join(path.dirname(moduleFile),'log-disk-budget.js'));
 for(let name of names){
  if(path.basename(name)!==name) throw Error('Provide basename only');
  if(segments.isOpenLogFile(name)) {await recovery.quarantineOpen(dir,name,true); name=name.slice(0,-5)+'.quarantine';}
  if(!segments.isQuarantinedLogFile(name)) throw Error('Not a recognized quarantine filename');
  const file=path.join(dir,name), stat=await fs.lstat(file); if(!stat.isFile()) throw Error('Unsafe source');
  if(!await recovery.readRecoveryManifest(file)&&!admission(await sampleDisk(dir),stat.size,'error',settings)) throw Error('Insufficient recovery disk capacity');
  const result=await recovery.recoverQuarantine(dir,name);console.log(JSON.stringify(result));
 }
}
main().catch(e=>{console.error('Offline recovery failed:',e.code||e.message);process.exitCode=1;});
