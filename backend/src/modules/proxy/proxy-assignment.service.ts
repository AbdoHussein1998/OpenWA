import { recentProxyTest } from './proxy-test-policy';
import { recordProxyMetric } from '../../common/metrics/proxy-metrics';
import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { Session, SessionStatus } from '../session/entities/session.entity';
import { Proxy } from './entities/proxy.entity';
import { assertProxyCapacity, selectProxyForCreation, ProxyResolutionError, type ProxyAllocationCandidate } from './domain/proxy-policy';
import { assertProxyMutationTransaction, withProxyMutationTransaction } from './proxy-allocation-lock';
import { ProxyAllocationContextService, type ProxyAllocationContext } from './proxy-allocation-context.service';
import { ProxyRegistryService } from './proxy-registry.service';

/** Reject client route overrides only in centralized mode; never silently discard credentials. */
export function assertCentralizedCreateInput(input: { proxyUrl?: unknown; proxyType?: unknown }): void {
  if (input.proxyUrl !== undefined || input.proxyType !== undefined) {
    throw new BadRequestException({ code: 'LEGACY_PROXY_INPUT_DISABLED', message: 'Proxy assignment is centrally managed' });
  }
}

@Injectable()
export class ProxyAssignmentService {
  constructor(@InjectDataSource('data') private readonly source: DataSource,
    private readonly registry: ProxyRegistryService, private readonly contexts: ProxyAllocationContextService) {}

  /** Called ONLY by SessionService.create. The committed row is the capacity reservation.
   * The caller still translates unique violations and emits the post-commit hook.
   */
  async createNewSession(session: Session): Promise<Session> {
    if (session.status !== SessionStatus.CREATED || session.id || session.assignedProxyId ||
        session.proxyUrl != null || session.proxyType != null || session.legacyProxySecretRequired) {
      throw new BadRequestException({ code: 'PROXY_CREATE_INTENT_INVALID' });
    }
    const release = this.contexts.reserve();
    try {
      return await withProxyMutationTransaction(this.source, async manager => {
        const context = this.contexts.capture();
        const selected = await this.allocateForNewSession(manager, context);
        // No client-provided assignment, generation or lifecycle fields are trusted.
        session.assignedProxyId = selected;
        session.proxyConfigVersion = selected === null ? 0 : 1;
        session.proxyUrl = null;
        session.proxyType = null;
        session.legacyProxySecretRequired = false;
        session.lifecycleIntent = 'UNSPECIFIED';
        session.lifecycleGeneration = 0;
        // Only centralized new rows get positive never-started evidence. Runtime tracking
        // must be implemented before allocation is enabled (Phase 7/9).
        session.everStarted = false;
        const saved = await manager.save(session);
        this.contexts.assertCurrent(context);
        return saved;
      });
    } finally { release(); }
  }

  async allocateForNewSession(manager: EntityManager, context: ProxyAllocationContext): Promise<string | null> {
    try {
      assertProxyMutationTransaction(manager);
      // One grouped count projection, including stopped/failed/never-started rows.
      // Read only deployed candidates; full rows are still validated but need no decryption.
      const { raw, entities } = await manager.getRepository(Proxy).createQueryBuilder('proxy')
        .addSelect('proxy.secretEncrypted')
        .addSelect(q => q.select('COUNT(*)').from(Session, 'session')
          .where('session.assignedProxyId = proxy.id'), 'assigned_count')
        .where('proxy.status = :status', { status: 'DEPLOYED' })
        .orderBy('proxy.id', 'ASC').getRawAndEntities();
      const counts = new Map<string, number>();
      for (const row of raw) {
        const id = row.proxy_id;
        const count = row.assigned_count;
        if (typeof id !== 'string' || counts.has(id) ||
            !((typeof count === 'number' && Number.isSafeInteger(count)) ||
              (typeof count === 'string' && /^\d+$/.test(count)))) throw new Error('PROXY_COUNT_INVALID');
        const used = Number(count);
        if (!Number.isSafeInteger(used) || used < 0) throw new Error('PROXY_COUNT_INVALID');
        counts.set(id, used);
      }
      if (counts.size !== entities.length) throw new Error('PROXY_COUNT_INVALID');
      const candidates: ProxyAllocationCandidate[] = entities.map(proxy => {
        const used = counts.get(proxy.id);
        if (used === undefined || proxy.status !== 'DEPLOYED' || proxy.capacity === null) throw new Error('PROXY_RECORD_INVALID');
        assertProxyCapacity(proxy.capacity);
        if (used > proxy.capacity || !(proxy.deployedAt instanceof Date) || !Number.isFinite(proxy.deployedAt.getTime())) throw new Error('PROXY_RECORD_INVALID');
        const eligibility = used === proxy.capacity ? 'unsupported' :
          !recentProxyTest(proxy) ? 'unknown' : context.support(this.registry.network(proxy));
        return { id: proxy.id, status: proxy.status, capacity: proxy.capacity, used, deployedAt: proxy.deployedAt, eligibility };
      });
      const decision = selectProxyForCreation(candidates);
      return decision.kind === 'assigned' ? decision.proxyId : null;
    } catch (error) {
      // Never pass decrypted configuration, SQL parameters or a provider exception to logging.
      recordProxyMetric('allocation_failed');
      const code = error instanceof ProxyResolutionError && error.code === 'PROXY_ELIGIBILITY_UNCERTAIN'
        ? error.code : 'PROXY_ALLOCATION_UNAVAILABLE';
      throw new ServiceUnavailableException({ code, message: 'Proxy allocation could not be safely completed' });
    }
  }
}
