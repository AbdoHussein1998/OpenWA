import { Module } from '@nestjs/common';
import { ProxyCoreModule } from './proxy-core.module';
import { SessionModule } from '../session/session.module';
import { AuditModule } from '../audit/audit.module';
import { ProxyController } from './proxy.controller';
import { ProxyAuditService } from './proxy-audit.service';
import { ProxyTestService } from './proxy-test.service';
import { ProxyReconcilerService } from './proxy-reconciler.service';
import { ProxyFeatureGate } from './proxy-feature-gate';

@Module({
  imports: [ProxyCoreModule, SessionModule, AuditModule],
  controllers: [ProxyController],
  providers: [ProxyFeatureGate, ProxyAuditService, ProxyTestService, ProxyReconcilerService],
})
export class ProxyAdministrationModule {}
