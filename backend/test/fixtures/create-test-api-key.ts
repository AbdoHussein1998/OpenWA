import type { INestApplication } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import type { Repository } from 'typeorm';
import { ApiKeyProvisioningService } from '../../src/modules/auth/api-keys/api-key-provisioning.service';
import { ApiKeyRole } from '../../src/modules/auth/auth.levels.constants';
import type { CreateApiKeyDto } from '../../src/modules/auth/dto';
import { ApiKey } from '../../src/modules/auth/entities/api-key.entity';

export async function createTestApiKey(app: INestApplication, dto: CreateApiKeyDto) {
  const keys = app.get<Repository<ApiKey>>(getRepositoryToken(ApiKey, 'main'));
  const admins = await keys.findBy({ role: ApiKeyRole.ADMIN, isActive: true });
  const actor = admins.find(key => !key.allowedSessions?.length && (!key.expiresAt || key.expiresAt > new Date()));
  if (!actor) throw new Error('Test app has no active unscoped admin for credential provisioning');
  return app.get(ApiKeyProvisioningService).createApiKey(dto, actor);
}
