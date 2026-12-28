// archiver v8 is ESM-only (pulled in transitively via @Global StorageModule); stub for ts-jest CJS.
jest.mock('archiver', () => ({ TarArchive: jest.fn() }));

// Route configuration writes to the per-suite temp directory, including failed authorization tests.
jest.mock('../src/modules/infra/generated-env', () => {
  const fs = jest.requireActual<typeof import('node:fs')>('node:fs');
  const path = jest.requireActual<typeof import('node:path')>('node:path');
  const dotenv = jest.requireActual<typeof import('dotenv')>('dotenv');
  const directory = process.env.PLUGIN_STATE_DIR!;
  fs.mkdirSync(directory, { recursive: true });
  const overlay = path.join(directory, '.env.generated');
  return {
    generatedEnvPath: () => overlay,
    readGeneratedEnv: () => fs.existsSync(overlay) ? dotenv.parse(fs.readFileSync(overlay)) : {},
  };
});

import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { applyGlobalValidation } from './../src/config/app-validation';
import { createTestApiKey } from './fixtures/create-test-api-key';
import { ApiKeyRole } from './../src/modules/auth/entities/api-key.entity';
import { Session } from './../src/modules/session/entities/session.entity';
import { ConfigService } from '@nestjs/config';
import { Message } from '../src/modules/message/entities/message.entity';

/**
 * The infrastructure routes carry no session dimension, so the ApiKeyGuard's route-param fence can
 * never bite on them: a session-restricted ADMIN key would otherwise export or replace the whole
 * deployment database, rewrite global engine configuration, or stop deployment services. They must
 * reject scoped keys outright, while leaving unrestricted ADMIN keys fully functional.
 */
describe('Infrastructure routes reject session-scoped keys (e2e)', () => {
  let app: INestApplication<App>;
  let scopedKey: string; // ADMIN, allowedSessions: [sessA]
  let adminKey: string; // ADMIN, unrestricted
  let sessionId: string;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    applyGlobalValidation(app);
    await app.init();

    const sessionRepo: Repository<Session> = app.get(getRepositoryToken(Session, 'data'));
    const sessA = await sessionRepo.save(sessionRepo.create({ name: `e2e-infra-scope-${Date.now()}` }));
    sessionId = sessA.id;

    scopedKey = (
      await createTestApiKey(app, { name: 'e2e-infra-scoped', role: ApiKeyRole.ADMIN, allowedSessions: [sessA.id] })
    ).rawKey;
    adminKey = (await createTestApiKey(app, { name: 'e2e-infra-admin', role: ApiKeyRole.ADMIN })).rawKey;
  });

  afterAll(async () => {
    try {
      await app?.close();
    } catch {
      /* ignore teardown-only multi-datasource quirk */
    }
  });

  it('rejects a scoped ADMIN on GET /api/infra/export-data', async () => {
    await request(app.getHttpServer()).get('/api/infra/export-data').set('X-API-Key', scopedKey).expect(403);
  });

  it('rejects a scoped ADMIN on POST /api/infra/import-data', async () => {
    await request(app.getHttpServer())
      .post('/api/infra/import-data')
      .set('X-API-Key', scopedKey)
      .send({ tables: {} })
      .expect(403);
  });

  it('rejects a scoped ADMIN on GET /api/infra/config', async () => {
    await request(app.getHttpServer()).get('/api/infra/config').set('X-API-Key', scopedKey).expect(403);
  });

  it('allows only an unrestricted admin to read and update chat media settings', async () => {
    const operator = await createTestApiKey(app, { name: 'media-operator', role: ApiKeyRole.OPERATOR });
    const server = app.getHttpServer();
    const path = '/api/infra/config';
    const update = { media: { onDemand: true, timeoutMs: 60000, archiveEnabled: true } };
    for (const key of [operator.rawKey, scopedKey]) {
      await request(server).get(path).set('X-API-Key', key).expect(403);
      await request(server).put(path).set('X-API-Key', key).send(update).expect(403);
    }
    await request(server).put(path).set('X-API-Key', adminKey).send({ media: { concurrency: 0 } }).expect(400);
    const saved = await request(server).put(path).set('X-API-Key', adminKey).send(update).expect(200);
    expect(saved.body.saved).toBe(true);
    const result = await request(server).get(path).set('X-API-Key', adminKey).expect(200);
    expect(result.body.media).toMatchObject({ ...update.media, pendingRestart: true });
  });

  it('keeps attachment reads scoped and checks the running setting before serving bytes', async () => {
    const config = app.get(ConfigService);
    const messages = app.get<Repository<Message>>(getRepositoryToken(Message, 'data'));
    await messages.insert({
      sessionId, chatId: '123@c.us', from: '123@c.us', to: 'me', waMessageId: 'image-id', type: 'image',
      metadata: { media: { mimetype: 'image/jpeg', data: 'YWJj' } },
    });
    const server = app.getHttpServer();
    const path = '/api/sessions/' + sessionId + '/messages/123%40c.us/image-id/media';
    const previous = config.get('chatMedia.onDemand');
    try {
      config.set('chatMedia.onDemand', false);
      await request(server).post(path).set('X-API-Key', scopedKey).expect(404);
      config.set('chatMedia.onDemand', true);
      await request(server).post(path.replace('123%40', '456%40')).set('X-API-Key', scopedKey).expect(404);
      const result = await request(server).post(path).set('X-API-Key', scopedKey).expect(200);
      expect(result.headers['content-type']).toContain('image/jpeg');
      expect(result.headers['content-disposition']).toBe('attachment');
      expect(result.body).toEqual(Buffer.from('abc'));
    } finally {
      config.set('chatMedia.onDemand', previous);
    }
  });

  it('leaves the public health route reachable without a key', async () => {
    await request(app.getHttpServer()).get('/api/infra/health').expect(200);
  });

  it('leaves an unrestricted ADMIN able to read the export', async () => {
    await request(app.getHttpServer()).get('/api/infra/export-data').set('X-API-Key', adminKey).expect(200);
  });
});
