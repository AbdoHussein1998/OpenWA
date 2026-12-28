import { ConflictException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { AddManagedProxyFoundation1789614000000 } from '../../database/migrations/1789614000000-AddManagedProxyFoundation';
import { AddSessionRuntimeAttempts1789617600000 } from '../../database/migrations/1789617600000-AddSessionRuntimeAttempts';
import { AddSessionRecoveryEvidence1798047200000 } from '../../database/migrations/1798047200000-AddSessionRecoveryEvidence';
import { AddSessionRestarts1798048000000 } from '../../database/migrations/1798048000000-AddSessionRestarts';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/entities/audit-log.entity';
import { Proxy } from '../proxy/entities/proxy.entity';
import { ProxyOperation } from '../proxy/entities/proxy-operation.entity';
import { ProxyReconfigurationJob } from '../proxy/entities/proxy-reconfiguration-job.entity';
import { RecoveryOperation, RuntimeBinding } from '../proxy/entities/runtime-binding.entity';
import { SessionRuntimeAttempt } from '../proxy/entities/session-runtime-attempt.entity';
import { Session, SessionStatus } from './entities/session.entity';
import { SessionRestartOperation } from './entities/session-restart-operation.entity';
import { SessionRestartService } from './session-restart.service';
import type { SessionService } from './session.service';
import { withProxyMutationTransaction } from '../proxy/proxy-allocation-lock';

async function waitForTerminal(service: SessionRestartService, sessionId: string, requestId: string) {
  for (let i = 0; i < 60; i++) {
    const receipt = await service.read(sessionId, requestId);
    if (!receipt.active) return receipt;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Restart operation did not reach a terminal state');
}

describe('SessionRestartService', () => {
  let directory: string;
  let ds: DataSource;
  let audit: { logInfo: jest.Mock };
  let targets: Map<string, { id: string; ownerId: string }>;
  let busy: Set<string>;
  let restartOwnedImpl: jest.Mock;
  let sessions: SessionService;
  let service: SessionRestartService;

  const ownerId = 'runtime:' + randomUUID();
  const incarnation = ownerId.slice(8);

  async function seedActiveSession(status: SessionStatus = SessionStatus.READY) {
    const id = randomUUID();
    const attemptId = randomUUID();
    const now = new Date();
    const lease = new Date(now.getTime() + 60_000);
    await ds.getRepository(Session).insert({
      id,
      name: 's-' + id.slice(0, 8),
      status,
      phone: '15550001111',
      everStarted: true,
      lifecycleIntent: 'RUN',
      lifecycleGeneration: 1,
      proxyConfigVersion: 1,
      nodeId: ownerId,
      claimedAt: now,
      leaseExpiresAt: lease,
    });
    await ds.getRepository(SessionRuntimeAttempt).insert({
      id: attemptId,
      sessionId: id,
      ownerId,
      incarnation,
      lifecycleGeneration: 1,
      proxyConfigVersion: 1,
      runtimeKind: 'chromium-direct',
      providerFingerprint: 'fp-test',
      retirementKind: 'chromium-direct',
      retirementReference: null,
      state: 'ACTIVE',
      reservedAt: now,
      retiredAt: null,
    });
    targets.set(id, { id: attemptId, ownerId });
    return { id, attemptId };
  }

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'openwa-session-restart-'));
    ds = await new DataSource({
      type: 'better-sqlite3',
      database: join(directory, 'test.sqlite'),
      synchronize: false,
      entities: [
        Session,
        SessionRestartOperation,
        SessionRuntimeAttempt,
        Proxy,
        ProxyOperation,
        ProxyReconfigurationJob,
        RuntimeBinding,
        RecoveryOperation,
      ],
    }).initialize();
    await ds.query(`CREATE TABLE sessions (id varchar PRIMARY KEY NOT NULL, name text UNIQUE NOT NULL,
      "ownerTeamLeaderId" varchar, status text NOT NULL DEFAULT 'created', phone text, "targetPhone" text,
      "pushName" text, config text DEFAULT '{}', "proxyUrl" text, "proxyType" text, "connectedAt" text,
      "lastActiveAt" text, "nodeId" text, "claimedAt" text, "nodeUrl" text, "leaseExpiresAt" text,
      "createdAt" datetime NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" datetime NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    await ds.transaction(m => new AddManagedProxyFoundation1789614000000().up(m.queryRunner!));
    await ds.transaction(m => new AddSessionRuntimeAttempts1789617600000().up(m.queryRunner!));
    await ds.transaction(m => new AddSessionRecoveryEvidence1798047200000().up(m.queryRunner!));
    await ds.transaction(m => new AddSessionRestarts1798048000000().up(m.queryRunner!));
    targets = new Map();
    busy = new Set();
    audit = { logInfo: jest.fn().mockResolvedValue(undefined) };
    restartOwnedImpl = jest.fn();
    sessions = {
      restartTarget: (id: string) => targets.get(id),
      isProxyLifecycleBusy: (id: string) => busy.has(id),
      restartOwned: restartOwnedImpl,
    } as unknown as SessionService;
    service = new SessionRestartService(ds, sessions, audit as unknown as AuditService);
  });

  afterEach(async () => {
    if (ds?.isInitialized) await ds.destroy();
    rmSync(directory, { recursive: true, force: true });
  });

  async function retireAttempt(attemptId: string) {
    await withProxyMutationTransaction(ds, m =>
      m.getRepository(SessionRuntimeAttempt).update(attemptId, {
        state: 'RETIRED',
        retirementReference: 'chromium-direct:fixture-' + attemptId,
        retiredAt: new Date(),
      }),
    );
  }

  it('transitions stopping -> verifying -> starting -> connected and audits the result', async () => {
    const { id, attemptId } = await seedActiveSession(SessionStatus.READY);
    const other = await seedActiveSession(SessionStatus.READY);
    const replacementId = randomUUID();
    const seenStates: string[] = [];
    restartOwnedImpl.mockImplementation(async (sessionId, pred, _gen, _ver, retired, verifying) => {
      await retireAttempt(pred);
      await verifying();
      seenStates.push((await service.read(sessionId, requestId)).state);
      await retired();
      seenStates.push((await service.read(sessionId, requestId)).state);
      targets.set(sessionId, { id: replacementId, ownerId });
      await ds.getRepository(Session).update(sessionId, { status: SessionStatus.READY });
    });

    const review = await service.review(id, 'admin-1');
    expect(review.revision).toMatch(/^[0-9]{13}\.[a-f0-9]{64}$/);
    const requestId = randomUUID();
    const accepted = await service.submit(id, 'admin-1', { requestId, revision: review.revision! });
    expect(accepted).toMatchObject({ operationId: requestId, state: 'stopping', active: true });

    const done = await waitForTerminal(service, id, requestId);
    expect(seenStates).toEqual(['verifying', 'starting']);
    expect(done).toMatchObject({ operationId: requestId, state: 'connected', active: false, replacement: replacementId });
    expect(audit.logInfo).toHaveBeenCalledWith(AuditAction.SESSION_RESTART_RESULT, {
      sessionId: id,
      metadata: { operationId: requestId, actorId: 'admin-1', outcome: 'connected' },
    });
    expect(targets.get(other.id)?.id).toBe(other.attemptId);
    expect(attemptId).not.toBe(replacementId);
  });

  it('records pairing_required when replacement starts in qr_ready instead of ready', async () => {
    const { id } = await seedActiveSession(SessionStatus.READY);
    const replacementId = randomUUID();
    restartOwnedImpl.mockImplementation(async (sessionId, pred, _gen, _ver, retired, verifying) => {
      await retireAttempt(pred);
      await verifying();
      await retired();
      targets.set(sessionId, { id: replacementId, ownerId });
      await ds.getRepository(Session).update(sessionId, { status: SessionStatus.QR_READY });
    });

    const { revision } = await service.review(id, 'admin-1');
    const requestId = randomUUID();
    await service.submit(id, 'admin-1', { requestId, revision: revision! });
    const done = await waitForTerminal(service, id, requestId);
    expect(done).toMatchObject({ state: 'pairing_required', active: false, replacement: replacementId });
  });

  it('replays identical requestId, rejects changed revision/actor, and enforces 60s cooldown', async () => {
    const { id } = await seedActiveSession(SessionStatus.READY);
    const nextAttemptId = randomUUID();
    restartOwnedImpl.mockImplementation(async (sessionId, pred, _gen, _ver, retired, verifying) => {
      await retireAttempt(pred);
      await verifying();
      await retired();
      await withProxyMutationTransaction(ds, m =>
        m.getRepository(SessionRuntimeAttempt).insert({
          id: nextAttemptId,
          sessionId,
          ownerId,
          incarnation,
          lifecycleGeneration: 1,
          proxyConfigVersion: 1,
          runtimeKind: 'chromium-direct',
          providerFingerprint: 'fp-test',
          retirementKind: 'chromium-direct',
          retirementReference: null,
          state: 'ACTIVE',
          reservedAt: new Date(),
          retiredAt: null,
        }),
      );
      targets.set(sessionId, { id: nextAttemptId, ownerId });
    });
    const { revision } = await service.review(id, 'admin-1');
    const requestId = randomUUID();
    const first = await service.submit(id, 'admin-1', { requestId, revision: revision! });
    const replay = await service.submit(id, 'admin-1', { requestId, revision: revision! });
    expect(replay.operationId).toBe(first.operationId);
    expect(restartOwnedImpl).toHaveBeenCalledTimes(1);

    await expect(service.submit(id, 'admin-2', { requestId, revision: revision! })).rejects.toBeInstanceOf(ConflictException);
    await expect(service.submit(id, 'admin-1', { requestId, revision: `${Date.now()}.${'a'.repeat(64)}` })).rejects.toBeInstanceOf(ConflictException);

    await waitForTerminal(service, id, requestId);
    const secondReview = await service.review(id, 'admin-1');
    expect(secondReview.revision).toBeDefined();
    await expect(
      service.submit(id, 'admin-1', { requestId: randomUUID(), revision: secondReview.revision! }),
    ).rejects.toMatchObject({ status: 429 });
  });

  it('blocks replacement if predecessor is not retired and reports safe reason', async () => {
    const { id } = await seedActiveSession(SessionStatus.READY);
    restartOwnedImpl.mockImplementation(async (_sessionId, _pred, _gen, _ver, retired, verifying) => {
      await verifying();
      await retired(); // Predecessor remains ACTIVE in DB -> must throw RETIREMENT_UNVERIFIED
    });
    const { revision } = await service.review(id, 'admin-1');
    const requestId = randomUUID();
    await service.submit(id, 'admin-1', { requestId, revision: revision! });
    const done = await waitForTerminal(service, id, requestId);
    expect(done).toMatchObject({ state: 'blocked', reason: 'RETIREMENT_UNVERIFIED', active: false });
  });

  it('records failed with safe reason when start fails after retirement, even if audit fails', async () => {
    const { id } = await seedActiveSession(SessionStatus.READY);
    audit.logInfo.mockRejectedValue(new Error('audit down'));
    restartOwnedImpl.mockImplementation(async (_sessionId, pred, _gen, _ver, retired, verifying) => {
      await retireAttempt(pred);
      await verifying();
      await retired();
      throw new Error('secret-token-should-never-leak');
    });
    const { revision } = await service.review(id, 'admin-1');
    const requestId = randomUUID();
    await service.submit(id, 'admin-1', { requestId, revision: revision! });
    const done = await waitForTerminal(service, id, requestId);
    expect(done).toMatchObject({ state: 'failed', reason: 'START_FAILED', active: false });
    expect(JSON.stringify(done)).not.toContain('secret-token');
  });

  it('rejects stale revision, wrong actor, and changed route version', async () => {
    const { id } = await seedActiveSession(SessionStatus.READY);
    const { revision } = await service.review(id, 'admin-1');
    const stale = `${Date.now() - 121_000}.${revision!.split('.')[1]}`;
    await expect(service.submit(id, 'admin-1', { requestId: randomUUID(), revision: stale })).rejects.toBeInstanceOf(ConflictException);
    await expect(service.submit(id, 'admin-2', { requestId: randomUUID(), revision: revision! })).rejects.toBeInstanceOf(ConflictException);

    await ds.getRepository(Session).update(id, { proxyConfigVersion: 2 });
    await expect(service.submit(id, 'admin-1', { requestId: randomUUID(), revision: revision! })).rejects.toBeInstanceOf(ConflictException);
  });

  it('rejects active interrupted op until predecessor is retired and owner changes', async () => {
    const { id, attemptId } = await seedActiveSession(SessionStatus.READY);
    const oldOwner = 'runtime:' + randomUUID();
    const oldStarted = String(Date.now() - 120_000);
    const oldReq = randomUUID();
    await ds.getRepository(SessionRestartOperation).insert({
      requestId: oldReq,
      sessionId: id,
      activeSession: id,
      actor: 'admin-1',
      revision: `${oldStarted}.${'b'.repeat(64)}`,
      predecessor: attemptId,
      owner: oldOwner,
      generation: 1,
      version: 1,
      startedAt: oldStarted,
      state: 'stopping',
      reason: null,
      replacement: null,
      finishedAt: null,
    });
    const rev1 = (await service.review(id, 'admin-1')).revision!;
    await expect(service.submit(id, 'admin-1', { requestId: randomUUID(), revision: rev1 })).rejects.toBeInstanceOf(ConflictException);

    // Retire predecessor and insert a new active attempt under the current owner.
    const nextAttemptId = randomUUID();
    await retireAttempt(attemptId);
    await ds.getRepository(SessionRuntimeAttempt).insert({
      id: nextAttemptId,
      sessionId: id,
      ownerId,
      incarnation,
      lifecycleGeneration: 2,
      proxyConfigVersion: 1,
      runtimeKind: 'chromium-direct',
      providerFingerprint: 'fp-test',
      retirementKind: 'chromium-direct',
      retirementReference: null,
      state: 'ACTIVE',
      reservedAt: new Date(),
      retiredAt: null,
    });
    await ds.getRepository(Session).update(id, { lifecycleGeneration: 2 });
    targets.set(id, { id: nextAttemptId, ownerId });
    restartOwnedImpl.mockImplementation(async (sessionId, pred, _gen, _ver, retired, verifying) => {
      await retireAttempt(pred);
      await verifying();
      await retired();
      targets.set(sessionId, { id: randomUUID(), ownerId });
    });

    const rev2 = (await service.review(id, 'admin-1')).revision!;
    const req2 = randomUUID();
    await service.submit(id, 'admin-1', { requestId: req2, revision: rev2 });
    const oldOp = await service.read(id, oldReq);
    expect(oldOp).toMatchObject({ state: 'interrupted', reason: 'INTERRUPTED_RECONCILED', active: false });
    await waitForTerminal(service, id, req2);
  });
});
