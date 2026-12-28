// Child of session-runtime-attempt.integration.spec.ts. No external adapter or traffic.
require('ts-node/register/transpile-only');
const { randomUUID } = require('node:crypto');
const { DataSource } = require('typeorm');
const { ConfigService } = require('@nestjs/config');
const { Session } = require('../src/modules/session/entities/session.entity');
const { SessionOwnershipService } = require('../src/modules/session/session-ownership.service');
const { Proxy } = require('../src/modules/proxy/entities/proxy.entity');
const { ProxyOperation } = require('../src/modules/proxy/entities/proxy-operation.entity');
const { ProxyReconfigurationJob } = require('../src/modules/proxy/entities/proxy-reconfiguration-job.entity');
const { SessionRuntimeAttempt } = require('../src/modules/proxy/entities/session-runtime-attempt.entity');
const { SessionRuntimeAttemptService } = require('../src/modules/proxy/session-runtime-attempt.service');
const { ProxyJobStoreService } = require('../src/modules/proxy/proxy-job-store.service');
const { ProxyRegistryService } = require('../src/modules/proxy/proxy-registry.service');
const { ProxySecretService } = require('../src/modules/proxy/proxy-secret.service');
const { ProxyReconfigurationService } = require('../src/modules/proxy/proxy-reconfiguration.service');
const { ProxyResolverService } = require('../src/modules/proxy/proxy-resolver.service');

async function run({ options, stage, id }) {
  const ds = await new DataSource({
    ...options, entities: [Session, Proxy, ProxyOperation, ProxyReconfigurationJob, SessionRuntimeAttempt],
  }).initialize();
  if (stage === 'recover') {
    const { SessionCrashRecovery } = require('../src/modules/session/session-crash-recovery');
    const recovery = new SessionCrashRecovery(ds.getRepository(Session), 'runtime:' + randomUUID());
    process.once('message', async () => {
      try {
        const result = await recovery.recover(id);
        await ds.destroy();
        process.send(result, () => process.disconnect());
      } catch (error) {
        console.error(error);
        process.exit(1);
      }
    });
    process.send('ready');
    return;
  }
  const checkpoint = async name => {
    if (name !== stage) return;
    // Keep the IPC channel alive until SIGKILL. Never run graceful shutdown.
    process.on('message', () => {});
    process.send(name);
    await new Promise(() => {});
  };
  const ledger = new SessionRuntimeAttemptService(ds);
  const ownership = new SessionOwnershipService(ds.getRepository(Session), new ConfigService(), ledger);
  const owner = ownership.nodeId;
  const context = {
    reserve: () => () => {},
    capture: () => ({
      runtime: {engine:'baileys', key:'fixture', runtimeKind:null, retirementKind:'baileys'},
      support: () => 'verified',
    }),
    assertCurrent: () => {},
  };
  const registry = new ProxyRegistryService(ds, new ProxySecretService(new ConfigService()));
  const routes = new ProxyResolverService(ds, registry, context, ledger);
  const jobs = new ProxyJobStoreService(ds, ledger, routes);
  if (!await ownership.claim(id)) throw new Error('Unable to claim fixture');
  const first = (await routes.admitRuntime(await routes.resolve(id), owner, randomUUID())).reservation;
  await ledger.activate(first);
  const target = await registry.create({name:id, scheme:'http', host:'fixture.invalid', port:8080, authMethod:'none'});
  await ds.getRepository(Proxy).update(target.id,{lastTestStatus:'SUCCEEDED',lastTestAt:new Date()});
  const changes = new ProxyReconfigurationService(ds, registry, context);
  await changes.assign({actorId:'admin', scope:'deploy', proxyId:target.id, sessionIds:[id], capacity:1});
  const job = await ds.getRepository(ProxyReconfigurationJob).findOneByOrFail({sessionId:id});
  const lease = await jobs.claim(job.id, owner);
  const ref = 'baileys:' + first.id;
  await jobs.bindRestartPredecessor(lease, id, first.id, ref);
  await checkpoint('bound');
  await ledger.beginRetirement(first, ref);
  await checkpoint('retiring');
  await ledger.finishRetirement(first, ref);
  await checkpoint('retired');
  const admission = await jobs.prepareRestart(lease, id);
  await checkpoint('prepared');
  const route = await routes.resolve(id, admission);
  const next = (await routes.admitRuntime(route, owner, admission.replacementId)).reservation;
  await checkpoint('reserved');
  await ledger.activate(next);
  await checkpoint('active');
  if (stage === 'committing') {
    ds.subscribers.push({beforeTransactionCommit: () => checkpoint('committing')});
  }
  await jobs.completeRestart(admission, id);
  await checkpoint('committed');
  const nextRef = 'baileys:' + next.id;
  await ledger.beginRetirement(next, nextRef);
  await ledger.finishRetirement(next, nextRef);
  await checkpoint('closed');
  throw new Error('Unrecognized checkpoint');
}

process.once('message', input => run(input).catch(error => {
  console.error(error);
  process.exit(1);
}));
