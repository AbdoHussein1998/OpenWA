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

it('limits recovery to Admin in scope and rejects unreviewed commands', async () => {
  const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = module.createNestApplication();
  applyGlobalValidation(app);
  await app.init();
  try {
    const repo: Repository<Session> = app.get(getRepositoryToken(Session, 'data'));
    const a = await repo.save(repo.create({ name: 'recovery-a' }));
    const b = await repo.save(repo.create({ name: 'recovery-b' }));
    for (const role of [ApiKeyRole.ADMIN, ApiKeyRole.OPERATOR, ApiKeyRole.VIEWER]) {
      const { rawKey } = await createTestApiKey(app, { name: 'recovery-' + role, role, allowedSessions: [a.id] });
      const path = (id: string) => '/api/sessions/' + id + '/recovery';
      const server = request(app.getHttpServer());
      const admin = role === ApiKeyRole.ADMIN;
      await server
        .get(path(a.id))
        .set('X-API-Key', rawKey)
        .expect(admin ? 200 : 403);
      const runtime=(id:string)=>'/api/sessions/'+id+'/runtime-status';
      const status=await server.get(runtime(a.id)).set('X-API-Key',rawKey).expect(200);
      expect(status.body.state).toBe('offline');
      expect(status.body.revision).toBeUndefined();
      await server.get(runtime(b.id)).set('X-API-Key',rawKey).expect(404);
      await server.post('/api/sessions/'+a.id+'/restart').set('X-API-Key',rawKey)
        .send({port:49152,force:true}).expect(admin?400:403);
      if (admin) {
        const review = {requestId:a.id,revision:'0'.repeat(13)+'.'+'a'.repeat(64)};
        for (const reconnect of ['true','false',false,1,null]) {
          await server.post(path(a.id)).set('X-API-Key',rawKey).send({...review,reconnect}).expect(400);
        }
        await server.post(path(a.id)).set('X-API-Key',rawKey).send({...review,reconnect:true}).expect(409);
      }
      if (admin) await server.get(path(b.id)).set('X-API-Key', rawKey).expect(404);
      await server
        .post(path(a.id))
        .set('X-API-Key', rawKey)
        .send({ force: true })
        .expect(admin ? 400 : 403);
    }
  } finally {
    await app.close();
  }
}, 240000);
