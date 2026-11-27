import { BrowserSwitchGate } from '../../engine/browser/browser-switch-gate';
import { InfraBrowserActivationController } from './infra-browser-activation.controller';
import { InfraBrowserActivationService } from './infra-browser-activation.service';
import { Module, DynamicModule, Type } from '@nestjs/common';
import { BrowserManager } from '../../engine/browser/browser.manager';
import { BrowserManagedRuntimePlatform } from '../../engine/browser/runtime/browser-managed-runtime-platform';
import { BrowserInstalledArtifactService } from '../../engine/browser/dependencies/browser-installed-artifact.service';
import { createBrowserV2Verifier } from '../../engine/browser/compatibility/browser-v2-verifier-factory';
import { BROWSER_V2_VERIFIER } from '../../engine/browser/compatibility/browser-v2-verifier-token';
import { createBrowserV2ReadinessProjection, BROWSER_V2_READINESS, type BrowserV2ReadinessProjection } from '../../engine/browser/compatibility/browser-v2-readiness-projection';
import { InfraBrowserV2ActivationService } from './infra-browser-v2-activation.service';
import { InfraBrowserV2ActivationController } from './infra-browser-v2-activation.controller';
import { BrowserPackageInstallJobs } from '../../engine/browser/package-install/browser-install-job.coordinator';
import { BROWSER_PACKAGE_STORE, type BrowserPackageStore, FilesystemBrowserPackageStore } from '../../engine/browser/package-store';
import { InfraBrowserV2PackagesController } from './infra-browser-v2-packages.controller';
import { InfraBrowserV2PackagesService } from './infra-browser-v2-packages.service';
import { InfraStatusController } from './infra-status.controller';
import { InfraBrowserController } from './infra-browser.controller';
import { InfraBrowserSwitchController } from './infra-browser-switch.controller';
import { InfraBrowserSwitchService } from './infra-browser-switch.service';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Session } from '../session/entities/session.entity';
import { InfraBrowserService } from './infra-browser.service';
import { InfraConfigController } from './infra-config.controller';
import { InfraDataController } from './infra-data.controller';
import { InfraDataService } from './infra-data.service';
import { InfraStorageController } from './infra-storage.controller';
import { EngineModule } from '../../engine/engine.module';
import { DockerModule } from '../docker';
import { SessionModule } from '../session/session.module';
import { AuditService } from '../audit/audit.service';

// Only import QueueModule if explicitly enabled to avoid Redis connection errors. It registers and
// exports the webhook queue, which InfraStatusController injects (@Optional) to report live job counts.
const queueModules: Array<Type | DynamicModule> = [];
if (process.env.QUEUE_ENABLED === 'true') {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const queueModule = require('../queue/queue.module') as { QueueModule: Type };
  queueModules.push(queueModule.QueueModule);
}

@Module({
  // SessionModule gives InfraDataService the live-engine registry for the import pre-flight
  // orphan check. Its own imports (WebhookModule, StatusStoreModule) never point back here — no cycle.
  imports: [EngineModule, DockerModule, SessionModule, TypeOrmModule.forFeature([Session], 'data'), ...queueModules],
  controllers: [InfraBrowserActivationController, InfraStatusController, InfraConfigController, InfraDataController, InfraStorageController, InfraBrowserController, InfraBrowserSwitchController, InfraBrowserV2PackagesController, InfraBrowserV2ActivationController],
  providers: [InfraBrowserActivationService, InfraDataService, InfraBrowserService, InfraBrowserSwitchService,
    InfraBrowserV2ActivationService,
    { provide: BROWSER_V2_READINESS,
      useFactory: (store: BrowserPackageStore) => createBrowserV2ReadinessProjection(
        (store as FilesystemBrowserPackageStore).paths.root) ?? null,
      inject: [BROWSER_PACKAGE_STORE] },
    { provide: BrowserPackageInstallJobs, useFactory: (store: BrowserPackageStore, registry: BrowserManager) => new BrowserPackageInstallJobs(store, {
      root: (store as FilesystemBrowserPackageStore).paths.root, registry,
    }), inject: [BROWSER_PACKAGE_STORE, BrowserManager] },
    { provide: BrowserInstalledArtifactService, useFactory: (runtime: BrowserManagedRuntimePlatform) => runtime.artifacts,
      inject: [BrowserManagedRuntimePlatform] },
    { provide: BROWSER_V2_VERIFIER,
      useFactory: (runtime: BrowserManagedRuntimePlatform) => createBrowserV2Verifier(runtime),
      inject: [BrowserManagedRuntimePlatform] },
    { provide: InfraBrowserV2PackagesService,
      useFactory: (jobs: BrowserPackageInstallJobs, store: BrowserPackageStore, audit: AuditService,
        artifacts: BrowserInstalledArtifactService, readiness: BrowserV2ReadinessProjection | null,
        verifier: import('../../engine/browser/compatibility/browser-compatibility-runner').BrowserCompatibilityRunner | null, gate: BrowserSwitchGate) =>
        new InfraBrowserV2PackagesService(jobs, store, audit, artifacts, readiness ?? undefined, verifier ?? undefined, gate),
      inject: [BrowserPackageInstallJobs, BROWSER_PACKAGE_STORE, AuditService, BrowserInstalledArtifactService, BROWSER_V2_READINESS, BROWSER_V2_VERIFIER, BrowserSwitchGate] },
  ],
})
export class InfraModule {}
