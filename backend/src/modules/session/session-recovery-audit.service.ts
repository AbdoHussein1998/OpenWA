import { Injectable, OnModuleDestroy, OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { RecoveryOperation } from '../proxy/entities/runtime-binding.entity';
import { AuditService } from '../audit/audit.service';
import { AuditAction } from '../audit/entities/audit-log.entity';

// At-least-once audit projection. Retrying this operation never repeats session recovery.
@Injectable()
export class RecoveryAudit implements OnApplicationBootstrap, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
  constructor(
    @InjectDataSource('data') private db: DataSource,
    private audit: AuditService,
  ) {}
  onApplicationBootstrap() {
    if (process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED !== 'true') return;
    this.timer = setInterval(() => {
      if (!this.pending)
        this.pending = this.flush()
          .catch(() => undefined)
          .finally(() => {
            this.pending = undefined;
          });
    }, 15000);
    this.timer.unref();
  }
  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.pending;
  }
  async flush() {
    const repo = this.db.getRepository(RecoveryOperation);
    for (const row of await repo.find({ where: { audited: 0 }, order: { completedAt: 'ASC' }, take: 25 })) {
      const logged = await this.audit.logInfo(AuditAction.SESSION_RECOVERED, {
        sessionId: row.sessionId,
        metadata: { operationId: row.requestId, actorId: row.actor, outcome: row.result },
      });
      if (logged) await repo.update(row.requestId, { audited: 1 });
    }
  }
}
