import { SessionRuntimeAttemptService } from './session-runtime-attempt.service';
import { SessionRuntimeAttempt } from './entities/session-runtime-attempt.entity';
import { ProxyJobStoreService } from './proxy-job-store.service';
import { ProxyReconfigurationService } from './proxy-reconfiguration.service';
import { ProxyOperationService } from './proxy-operation.service';
import { ProxyResolverService } from './proxy-resolver.service';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ProxyAssignmentService } from './proxy-assignment.service';
import { ProxyAllocationContextService } from './proxy-allocation-context.service';
import { ProxyDeploymentService } from './proxy-deployment.service';
import { ProxySecretService } from './proxy-secret.service';
import { ProxyRegistryService } from './proxy-registry.service';
import { Proxy } from './entities/proxy.entity';
import { ProxyOperation } from './entities/proxy-operation.entity';
import { ProxyReconfigurationJob } from './entities/proxy-reconfiguration-job.entity';

/** Data connection only; no dependency on SessionModule or browser lifecycle. */
@Module({
  imports: [TypeOrmModule.forFeature([Proxy, ProxyOperation, ProxyReconfigurationJob, SessionRuntimeAttempt], 'data')],
  providers: [SessionRuntimeAttemptService, ProxySecretService, ProxyRegistryService, ProxyDeploymentService, ProxyAssignmentService, ProxyAllocationContextService, ProxyResolverService, ProxyReconfigurationService, ProxyOperationService, ProxyJobStoreService],
  exports: [SessionRuntimeAttemptService, TypeOrmModule, ProxySecretService, ProxyRegistryService, ProxyDeploymentService, ProxyAssignmentService, ProxyAllocationContextService, ProxyResolverService, ProxyReconfigurationService, ProxyOperationService, ProxyJobStoreService],
})
export class ProxyCoreModule {}
