import { recordProxyMetric } from '../../common/metrics/proxy-metrics';
import { isRestartAction, restartConflict } from './proxy-restart-admission';
import { Injectable, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { createLogger } from '../../common/services/logger.service';
import { SessionService } from '../session/session.service';
import { SessionOwnershipService } from '../session/session-ownership.service';
import { ProxyAllocationContextService } from './proxy-allocation-context.service';
import { ProxyJobStoreService } from './proxy-job-store.service';
import { ProxyAuditService } from './proxy-audit.service';
import type { ApiKey } from '../auth/entities/api-key.entity';
import { withProxyJobRenewal } from './proxy-job-renewal';

/** Owner-aware poller for STOP and restricted tracked local replacement. */
@Injectable()
export class ProxyReconcilerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger=createLogger('ProxyReconcilerService');
  private timer?: ReturnType<typeof setInterval>;
  private running=false;
  private closing=false;
  private lastDeferredLog=0;
  private afterJobId?: string;
  constructor(private readonly jobs: ProxyJobStoreService, private readonly contexts: ProxyAllocationContextService,
    private readonly sessions: SessionService, private readonly ownership: SessionOwnershipService,
    private readonly audit: ProxyAuditService) {}

  onApplicationBootstrap(): void {
    if(this.timer || this.closing) return;
    this.timer=setInterval(()=>void this.tick(),5_000);
    this.timer.unref?.();
    void this.tick();
  }
  onModuleDestroy(): void {
    this.closing=true;
    if(this.timer) clearInterval(this.timer);
    this.timer=undefined;
  }
  async tick(): Promise<void> {
    if(this.running || this.closing) return;
    this.running=true;
    let release: (()=>void)|undefined;
    try {
      // No cross-node maintenance contract yet; known cluster deployments are deferred.
      release=this.contexts.reserve();
      const owner=this.ownership.nodeId;
      const batchSize = 25;
      let batch = await this.jobs.due(owner, batchSize, this.afterJobId);
      if (!batch.length && this.afterJobId) batch = await this.jobs.due(owner, batchSize);
      this.afterJobId = batch.length === batchSize ? batch[batchSize - 1].id : undefined;
      for(const job of batch) {
        if(this.closing) break;
        // A disabled attempt ledger is not a failed launch. Preserve the retry budget.
        if (isRestartAction(job.action) && process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED !== 'true') continue;
        try {
          // Do not spend the bounded runtime retry budget on a still-settling local launch.
          if (this.sessions.isProxyLifecycleBusy(job.sessionId)) {
            recordProxyMetric('deferred_busy');
            continue;
          }
          if (job.action === 'STOP_ONLY' || job.action === 'KEEP_STOPPED') {
            await this.sessions.discardVerifiedProxyStopHandle(job.sessionId,job.desiredLifecycleGeneration,job.desiredProxyConfigVersion);
          }
          if (this.sessions.canReconcileIdleStop(job.sessionId)) {
            const localOwner = this.ownership.owns(job.sessionId) ? owner : undefined;
            const result = await this.jobs.completeNeverStartedStop(job.id) ?? await this.jobs.recoverVerifiedStop(job.id,localOwner);
            if (result) {
              await this.notifyCommittedStop(job);
              await this.auditCompletion(result.completedOperation);
              continue;
            }
          }
          // A matching node ID alone is not proof of this process's ownership after restart.
          if(!this.ownership.owns(job.sessionId)) {
            recordProxyMetric('deferred_owner');
            continue;
          }
          const lease=await this.jobs.claim(job.id,owner);
          if(!lease) {
            recordProxyMetric('deferred_claim');
            continue;
          }
          try {
            if (isRestartAction(job.action)) {
              if (process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED !== 'true') throw restartConflict();
              const recovered = await this.sessions.recoverProxyReplacement(job.sessionId, lease);
              if (recovered) {
                // completeRestart rechecks the lease, active lineage and current evidence
                // in the same transaction as the terminal write.
                const completion = await this.jobs.completeRestart(recovered, job.sessionId);
                recordProxyMetric('restart_recovered');
                await this.auditCompletion(completion);
                continue;
              }
              const runtime = this.sessions.captureProxyStop(job.sessionId);
              if (runtime) {
                if (!runtime.runtimeAttemptId) throw restartConflict();
                await this.jobs.bindRestartPredecessor(lease,job.sessionId,runtime.runtimeAttemptId,runtime.attemptId);
                await withProxyJobRenewal(() => this.jobs.renew(lease),() => runtime.retire());
                runtime.forget();
              }
              if (this.sessions.hasLocalProxyRuntime(job.sessionId)) throw restartConflict();
              const admission = await this.jobs.prepareRestart(lease,job.sessionId);
              await withProxyJobRenewal(() => this.jobs.renew(lease),() => this.sessions.reconcileProxyRestart(job.sessionId,admission));
              const completedOperation = await this.jobs.completeRestart(admission,job.sessionId);
              recordProxyMetric('restart_committed');
              await this.auditCompletion(completedOperation);
              continue;
            }
            if (job.action === 'KEEP_STOPPED' || job.action === 'STOP_ONLY') {
              const runtime = this.sessions.captureProxyStop(job.sessionId);
              if (runtime) {
                await this.jobs.bindLiveStop(lease, job.sessionId, runtime.attemptId);
                await withProxyJobRenewal(() => this.jobs.renew(lease), () => runtime.retire());
                const completedOperation = await this.jobs.completeLiveStop(lease, job.sessionId, runtime.attemptId);
                runtime.forget();
                await this.notifyCommittedStop(job);
                await this.auditCompletion(completedOperation);
                continue;
              }
            }
          } catch {
            // A failed teardown or stale claim leaves the bound identity and obligation intact.
          }
          recordProxyMetric(isRestartAction(job.action) ? 'restart_fenced' : 'retirement_unverified');
          await this.jobs.retry(lease,isRestartAction(job.action) ? 'PROXY_RESTART_FENCED' : 'RETIREMENT_UNVERIFIED');
        } catch { recordProxyMetric('reconciliation_deferred'); this.logger.warn('Proxy job deferred',{jobId:job.id,reasonCode:'RETIREMENT_UNVERIFIED'}); }
      }
    } catch {
      recordProxyMetric('reconciliation_deferred');
      if(Date.now()-this.lastDeferredLog>=60_000){
        this.lastDeferredLog=Date.now();
        this.logger.warn('Proxy reconciliation deferred',{reasonCode:'PROXY_RECONCILIATION_DEFERRED'});
      }
    }
    finally { release?.(); this.running=false; }
  }

  /** Retry existing STOP or proven pre-admission restart work; does not grant new mutations. */
  async requestRetry(operationId: string, sessionId: string, expectedAttempts: number, actor: ApiKey) {
    const release = this.contexts.reserve();
    let changed: boolean;
    try {
      const localOwner = this.ownership.owns(sessionId) ? this.ownership.nodeId : undefined;
      changed = await this.jobs.requeueFailed(operationId,sessionId,expectedAttempts,localOwner);
    } finally { release(); }
    if (changed) {
      try { await this.audit.record('retried',actor,{operationId,sessionId}); }
      catch { this.logger.warn('Unable to audit proxy retry',{operationId,sessionId}); }
      void this.tick();
    }
    return {operationId,sessionId,requeued:changed};
  }

  private async notifyCommittedStop(job: {sessionId: string; desiredLifecycleGeneration: number; desiredProxyConfigVersion: number}): Promise<void> {
    try {
      await this.sessions.publishCommittedProxyStop(job.sessionId,job.desiredLifecycleGeneration,job.desiredProxyConfigVersion);
    } catch {
      // A failed notification must not retry an already committed retirement or deletion.
      this.logger.warn('Unable to publish committed proxy STOP',{sessionId:job.sessionId,reasonCode:'PROXY_STATUS_NOTIFICATION_FAILED'});
    }
  }

  private async auditCompletion(operation: Awaited<ReturnType<ProxyJobStoreService['completeLiveStop']>>): Promise<void> {
    if (!operation) return;
    try {
      await this.audit.record('completed', undefined, operation);
    } catch {
      // The audit connection is separate from the committed job.
      this.logger.warn('Unable to audit completed proxy operation', { operationId: operation.operationId });
    }
  }
}
