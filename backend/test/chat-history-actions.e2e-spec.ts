// archiver v8 is ESM-only (pulled in transitively via @Global StorageModule); stub for ts-jest CJS.
jest.mock('archiver', () => ({ TarArchive: jest.fn() }));

import { Test, TestingModule } from '@nestjs/testing';

import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import request from 'supertest';

import { AppModule } from './../src/app.module';
import { applyGlobalValidation } from './../src/config/app-validation';
import { createTestApiKey } from './fixtures/create-test-api-key';
import { ApiKeyRole } from './../src/modules/auth/entities/api-key.entity';
import { Session } from './../src/modules/session/entities/session.entity';

it('scopes history controls to operator and admin within their assigned session', async () => {
  const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = module.createNestApplication();
  applyGlobalValidation(app);
  await app.init();
  try {
    const repo: Repository<Session> = app.get(getRepositoryToken(Session, 'data'));
    const a = await repo.save(repo.create({ name: 'history-a' }));
    const b = await repo.save(repo.create({ name: 'history-b' }));
    for (const role of [ApiKeyRole.ADMIN, ApiKeyRole.OPERATOR, ApiKeyRole.VIEWER]) {
      const { rawKey } = await createTestApiKey(app, { name: 'history-' + role, role, allowedSessions: [a.id] });
      const get = (id: string, path: string) =>
        request(app.getHttpServer())
          .get('/api/sessions/' + id + '/messages/123@c.us/' + path)
          .set('X-API-Key', rawKey);
      await get(a.id, 'window').expect(200);
      await get(a.id, 'history-actions').expect(role === ApiKeyRole.VIEWER ? 403 : 200);
      if (role !== ApiKeyRole.VIEWER) await get(b.id, 'history-actions').expect(404);
      await request(app.getHttpServer()).post('/api/sessions/'+a.id+'/messages/123@c.us/history-actions/refetch')
        .set('X-API-Key',rawKey).send({}).expect(role===ApiKeyRole.VIEWER?403:409);
    }
  } finally {
    await app.close();
  }
}, 240000);
