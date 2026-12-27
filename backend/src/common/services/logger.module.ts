import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { LOG_DATA_ENTITIES } from '../../modules/logging/entities';
import { LoggerService } from './logger.service';
import { ShutdownService } from './shutdown.service';
import { LogArchiveService } from './logging/log-archive.service';
import { LogDiagnosticsController } from './logging/log-diagnostics.controller';
import { LogHotStorageService } from './logging/log-hot-storage.service';
import { LogQueryController } from './logging/log-query.controller';
import { LogResourceMonitor } from './logging/log-resource-monitor';

@Global()
@Module({
  imports: [TypeOrmModule.forFeature([...LOG_DATA_ENTITIES], 'data')],
  controllers: [LogQueryController, LogDiagnosticsController],
  providers: [LoggerService, ShutdownService, LogArchiveService, LogHotStorageService, LogResourceMonitor],
  exports: [LoggerService, ShutdownService, LogArchiveService],
})
export class LoggerModule {}
