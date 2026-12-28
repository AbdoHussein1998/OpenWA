// Three disposable Docker containers. No application network, existing volumes,
// account data or WhatsApp connection. The only origin is fixture loopback.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const volume = 'openwa-profile-fixture-' + randomUUID();
const image = 'openwa-al-hakim-api:latest';
const dbSessionId = randomUUID();
const fixture = String.raw`
const {BrowserProfileManager} = require('./dist/engine/browser/browser-profile.manager');
const puppeteer = require('puppeteer');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {createServer} = require('node:http');
const manager = new BrowserProfileManager('/app/data/brave-profiles');
const name = 'fixture';
const id = process.env.FIXTURE_ID;
const round = Number(process.env.ROUND);
const logger = { log(){}, warn(){} };
(async()=>{
  const server = createServer((_,r)=>r.end('<html>Local profile test</html>'));
  await new Promise(resolve=>server.listen(43129,'127.0.0.1',resolve));
  let browser;
  try {
    if (!round) await manager.ensureProfile(name);
    else {
      const probe = await manager.inspectSameNodeProfile(name,{dbSessionId:id});
      assert.equal(probe.verdict,'NO_BROWSER_OWNER_DEAD');
      assert.equal(probe.identity,'verified');
      await manager.assertSavedProfile(name);
    }
    const release = await manager.acquireProfileLease(name,logger,{incarnation:randomUUID(),refuseLiveBrowser:true});
    await manager.assertNoConflictingBrowserProcesses(name,logger);
    await manager.bindProfileIdentity(name,id,release.ownerToken);
    await manager.removeStaleSingletonFiles(name,logger);
    browser = await puppeteer.launch({headless:true,executablePath:'/usr/bin/brave',
      userDataDir:manager.getProfilePath(name),
      args:['--no-sandbox','--disable-dev-shm-usage','--al-hakim-session='+name,'--al-hakim-lease='+release.ownerToken]});
    const page=await browser.newPage();
    await page.goto('http://127.0.0.1:43129/');
    if (round) assert.equal(await page.evaluate(()=>localStorage.getItem('fixture')),id);
    else await page.evaluate(value=>localStorage.setItem('fixture',value),id);
    const live = await manager.inspectSameNodeProfile(name,{dbSessionId:id});
    assert.equal(live.browserRunning,true);
    await assert.rejects(manager.acquireProfileLease(name,logger,{refuseLiveBrowser:true}),/locked/i);
    await browser.close();
    browser=undefined;
    // Simulate process exit before release in round 0. Round 1 must reclaim
    // the previous container's lock even when the OS process id is reused.
    if (round) await release();
    console.log('Container', round+1, 'passed, concurrent launch rejected');
  } finally {
    if(browser) await browser.close();
    server.close();
  }
})().catch(e=>{ console.error(e);process.exitCode=1; });
`;
if (!/^(npipe|unix):/.test(docker('context','inspect','--format','{{.Endpoints.docker.Host}}')) ||
    process.env.DOCKER_HOST || process.env.DOCKER_CONTEXT) throw Error('Local Docker required');
docker('volume','create',volume);
try {
  for (let i=0;i<3;i++) {
    execFileSync('docker', ['run','--rm','--init','-i','--network','none','--user','alhakim',
      '--hostname','openwa-fixture','--mount','type=volume,src='+volume+',dst=/app/data',
      '-e','FIXTURE_ID='+dbSessionId,'-e','ROUND='+i,'-e','HOME=/tmp',
      '--entrypoint','node',image,'-'],{input:fixture,stdio:['pipe','inherit','inherit']});
  }
} finally {
  docker('volume','rm',volume);
}
