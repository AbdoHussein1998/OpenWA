import { describeProxyAssignment } from './proxy-policy';
import type { Session } from '../../session/entities/session.entity';

export function sessionProxyProjection(session: Pick<Session, 'assignedProxyId' | 'proxyUrl' | 'legacyProxySecretRequired'>) {
  return describeProxyAssignment({
    assignedProxyId: session.assignedProxyId ?? null,
    legacyConfigured: session.proxyUrl !== null && session.proxyUrl !== undefined,
    legacyProxySecretRequired: session.legacyProxySecretRequired === true,
  });
}

/** Existing hook name, explicit safe payload v2. Never pass a persistence entity to plugins. */
export function sessionCreatedHookPayload(session: Session) {
  return {
    schemaVersion: 2 as const,
    id: session.id, name: session.name, status: session.status,
    targetPhone: session.targetPhone ?? null, phone: session.phone ?? null,
    pushName: session.pushName ?? null, createdAt: session.createdAt, updatedAt: session.updatedAt,
    proxy: sessionProxyProjection(session),
  };
}
