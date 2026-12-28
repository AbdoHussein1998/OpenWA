// archiver v8 is ESM-only (pulled in transitively via @Global StorageModule); stub for ts-jest CJS.
jest.mock('archiver', () => ({ TarArchive: jest.fn() }));

import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import request from 'supertest';

import { AppModule } from './../src/app.module';
import { applyGlobalValidation } from './../src/config/app-validation';
import { createTestApiKey } from './fixtures/create-test-api-key';
import { ApiKeyRole } from './../src/modules/auth/entities/api-key.entity';
import { Session, SessionStatus } from './../src/modules/session/entities/session.entity';
import { SessionRestartOperation } from './../src/modules/session/entities/session-restart-operation.entity';
import { SessionRuntimeAttempt } from './../src/modules/proxy/entities/session-runtime-attempt.entity';
import { SessionRestartService } from './../src/modules/session/session-restart.service';
import { SessionService } from './../src/modules/session/session.service';

it('enforces restart scope, strict validation, no-store headers, replay and 429 Retry-After', async () => {
  const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = module.createNestApplication();
  applyGlobalValidation(app);
  await app.init();
  try {
    const sessionsRepo: Repository<Session> = app.get(getRepositoryToken(Session, 'data'));
    const dataSource: DataSource = app.get(getDataSourceToken('data'));
    const attemptsRepo: Repository<SessionRuntimeAttempt> = dataSource.getRepository(SessionRuntimeAttempt);
    const restartsRepo: Repository<SessionRestartOperation> = dataSource.getRepository(SessionRestartOperation);
    const sessionService = app.get(SessionService);
    const restartService = app.get(SessionRestartService);

    const a = await sessionsRepo.save(sessionsRepo.create({
      name: 'restart-a-' + randomUUID().slice(0, 6),
      status: SessionStatus.READY,
      everStarted: true,
      lifecycleIntent: 'RUN',
      lifecycleGeneration: 1,
      proxyConfigVersion: 1,
      nodeId: 'runtime:' + randomUUID(),
      claimedAt: new Date(),
      leaseExpiresAt: new Date(Date.now() + 60_000),
    }));
    const b = await sessionsRepo.save(sessionsRepo.create({ name: 'restart-b-' + randomUUID().slice(0, 6) }));
    const attemptId = randomUUID();
    const ownerId = a.nodeId!;
    await attemptsRepo.insert({
      id: attemptId,
      sessionId: a.id,
      ownerId,
      incarnation: ownerId.slice(8),
      lifecycleGeneration: 1,
      proxyConfigVersion: 1,
      runtimeKind: 'chromium-direct',
      providerFingerprint: 'fp-e2e',
      retirementKind: 'chromium-direct',
      retirementReference: null,
      state: 'ACTIVE',
      reservedAt: new Date(),
      retiredAt: null,
    });

    const targetSpy = jest.spyOn(sessionService, 'restartTarget').mockImplementation(id =>
      id === a.id ? { id: attemptId, ownerId } as never : undefined,
    );
    const busySpy = jest.spyOn(sessionService, 'isProxyLifecycleBusy').mockReturnValue(false);
    const restartOwnedSpy = jest.spyOn(sessionService, 'restartOwned').mockImplementation(async (id, pred, _g, _v, retired, verifying) => {
      await attemptsRepo.update(pred, { state: 'RETIRED', retirementReference: 'chromium-direct:fixture-' + pred, retiredAt: new Date() });
      await verifying?.();
      await retired();
      targetSpy.mockImplementation(sessionId =>
        sessionId === a.id ? { id: randomUUID(), ownerId } as never : undefined,
      );
    });

    try {
      const server = request(app.getHttpServer());
      const admin = (await createTestApiKey(app, { name: 'restart-admin', role: ApiKeyRole.ADMIN, allowedSessions: [a.id] })).rawKey;
      const operator = (await createTestApiKey(app, { name: 'restart-op', role: ApiKeyRole.OPERATOR, allowedSessions: [a.id] })).rawKey;
      const viewer = (await createTestApiKey(app, { name: 'restart-viewer', role: ApiKeyRole.VIEWER, allowedSessions: [a.id] })).rawKey;

      const opStatus = await server.get(`/api/sessions/${a.id}/runtime-status`).set('X-API-Key', operator).expect(200);
      expect(opStatus.headers['cache-control']).toBe('private, no-store');
      expect(opStatus.body.revision).toBeUndefined();
      expect(opStatus.body.supportedActions ?? []).not.toContain('restart');

      await server.get(`/api/sessions/${b.id}/runtime-status`).set('X-API-Key', viewer).expect(404);
      await server.post(`/api/sessions/${a.id}/restart`).set('X-API-Key', operator).send({}).expect(403);
      await server.post(`/api/sessions/${a.id}/restart`).set('X-API-Key', viewer).send({}).expect(403);

      const adminStatus = await server.get(`/api/sessions/${a.id}/runtime-status`).set('X-API-Key', admin).expect(200);
      expect(adminStatus.headers['cache-control']).toBe('private, no-store');
      expect(adminStatus.body.revision).toMatch(/^[0-9]{13}\.[a-f0-9]{64}$/);

      for (const forbidden of [{ pid: 1 }, { port: 9222 }, { path: '/tmp' }, { force: true }, { proxy: 'http://x' }]) {
        await server
          .post(`/api/sessions/${a.id}/restart`)
          .set('X-API-Key', admin)
          .send({ requestId: randomUUID(), revision: adminStatus.body.revision, ...forbidden })
          .expect(400);
      }

      const requestId = randomUUID();
      const admitted = await server
        .post(`/api/sessions/${a.id}/restart`)
        .set('X-API-Key', admin)
        .send({ requestId, revision: adminStatus.body.revision })
        .expect(202);
      expect(admitted.body.operationId).toBe(requestId);

      // Identical replay stays 202.
      await server
        .post(`/api/sessions/${a.id}/restart`)
        .set('X-API-Key', admin)
        .send({ requestId, revision: adminStatus.body.revision })
        .expect(202);
      expect(restartOwnedSpy).toHaveBeenCalledTimes(1);

      // Changed revision with same requestId -> 409.
      await server
        .post(`/api/sessions/${a.id}/restart`)
        .set('X-API-Key', admin)
        .send({ requestId, revision: `${Date.now()}.${'0'.repeat(64)}` })
        .expect(409);

      // Wait for terminal outcome and verify no-store read.
      for (let i = 0; i < 40; i++) {
        const current = await restartService.read(a.id, requestId);
        if (!current.active) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      const polled = await server
        .get(`/api/sessions/${a.id}/restarts/${requestId}`)
        .set('X-API-Key', admin)
        .expect(200);
      expect(polled.headers['cache-control']).toBe('private, no-store');
      expect(polled.body.state).toBe('connected');
      await server.get(`/api/sessions/${b.id}/restarts/${requestId}`).set('X-API-Key', admin).expect(404);
      await server.get(`/api/sessions/${a.id}/restarts/${requestId}`).set('X-API-Key', operator).expect(403);

      // Cooldown returns 429 with numeric Retry-After header.
      const nextAttempt = randomUUID();
      await attemptsRepo.insert({
        id: nextAttempt,
        sessionId: a.id,
        ownerId,
        incarnation: ownerId.slice(8),
        lifecycleGeneration: 1,
        proxyConfigVersion: 1,
        runtimeKind: 'chromium-direct',
        providerFingerprint: 'fp-e2e',
        retirementKind: 'chromium-direct',
        retirementReference: null,
        state: 'ACTIVE',
        reservedAt: new Date(),
        retiredAt: null,
      });
      targetSpy.mockImplementation(id => (id === a.id ? { id: nextAttempt, ownerId } as never : undefined));
      const freshReview = await server.get(`/api/sessions/${a.id}/runtime-status`).set('X-API-Key', admin).expect(200);
      const cooldownRes = await server
        .post(`/api/sessions/${a.id}/restart`)
        .set('X-API-Key', admin)
        .send({ requestId: randomUUID(), revision: freshReview.body.revision })
        .expect(429);
      expect(Number(cooldownRes.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(await restartsRepo.countBy({ sessionId: a.id })).toBe(1);
    } finally {
      targetSpy.mockRestore();
      busySpy.mockRestore();
      restartOwnedSpy.mockRestore();
    }
  } finally {
    await app.close();
  }
}, 240000);
