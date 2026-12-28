import { SessionRestartService } from './session-restart.service';


import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';

import { ProxyCoreModule } from '../proxy/proxy-core.module';
import { AccessControlModule } from '../access-control/access-control.module';

import { Session } from './entities/session.entity';
import { Message } from '../message/entities/message.entity';
import { Agent } from '../teamleader/entities/agent.entity';

import { RecoveryAudit } from './session-recovery-audit.service';
import { SessionService } from './session.service';
import { SessionEngineLifecycle } from './session-engine-lifecycle.service';
import { SessionLidResolver } from './session-lid-resolver.service';
import { SessionLivenessWatchdog } from './session-liveness-watchdog.service';
import { SessionOwnershipService } from './session-ownership.service';
import { SessionProxyInterceptor } from './session-proxy.interceptor';
import { MessageProjector } from './message-projector.service';
import { SessionErrorStore } from './session-error-store.service';
import { SessionRestrictionStore } from './session-restriction-store.service';
import { PresenceStore } from './presence-store.service';

import { SessionController } from './session.controller';

import { WebhookModule } from '../webhook/webhook.module';
import { StatusStoreModule } from '../status-store/status-store.module';
import { ChatMediaModule } from '../chat-media/chat-media.module';
import { AutomationModule } from '../automation/automation.module';

import {
  PLUGIN_SESSION_PORT,
} from '../../core/plugins/plugin-host-ports';

@Module({
  /*
   * WebhookModule / StatusStoreModule / ChatMediaModule /
   * AutomationModule do not import SessionModule back, so the
   * dependency remains one-directional.
   */
  imports: [
    /*
     * Session runtime/data entities live in the `data` database.
     */
    TypeOrmModule.forFeature(
      [
        Session,
        Message,
      ],
      'data',
    ),

    /*
     * Agent principals live in the separate `main` database.
     *
     * SessionService needs Repository<Agent> only for Phase G
     * cross-database cleanup:
     *
     *   Session deleted
     *       ↓
     *   UPDATE Agent
     *   SET assignedSessionId = NULL
     *   WHERE assignedSessionId = deletedSessionId
     *
     * There is intentionally no Agent -> Session foreign key because
     * the two entities live in different databases.
     */
    TypeOrmModule.forFeature(
      [
        Agent,
      ],
      'main',
    ),

    /*
     * SessionController needs SessionTenantAccessService for
     * aggregate routes such as GET /sessions and stats/overview.
     */
    AccessControlModule,
    ProxyCoreModule,

    WebhookModule,
    StatusStoreModule,
    ChatMediaModule,
    AutomationModule,
  ],

  controllers: [
    SessionController,
  ],

  providers: [
    RecoveryAudit,
    SessionRestartService,
    /*
     * Global on purpose: any controller may carry a session
     * dimension. Inert unless NODE_URL is configured.
     */
    {
      provide:
        APP_INTERCEPTOR,

      useClass:
        SessionProxyInterceptor,
    },

    SessionService,
    SessionEngineLifecycle,
    SessionErrorStore,
    SessionRestrictionStore,
    PresenceStore,
    SessionLidResolver,
    SessionLivenessWatchdog,
    SessionOwnershipService,
    MessageProjector,

    /*
     * Alias the core plugin port to the existing SessionService
     * instance so lifecycle hooks still execute only once.
     */
    {
      provide:
        PLUGIN_SESSION_PORT,

      useExisting:
        SessionService,
    },
  ],

  exports: [
    SessionRestrictionStore,
    SessionService,
    MessageProjector,
    SessionOwnershipService,
  ],
})
export class SessionModule {}


