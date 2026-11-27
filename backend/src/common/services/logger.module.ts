import { LogDiagnosticsController } from './logging/log-diagnostics.controller';
import { LogResourceMonitor } from './logging/log-resource-monitor';
import { Global, Module } from '@nestjs/common';
import { LoggerService } from './logger.service';
import { ShutdownService } from './shutdown.service';
import { LogArchiveService } from './logging/log-archive.service';
import { LogHotStorageService } from './logging/log-hot-storage.service';
import { LogQueryController } from './logging/log-query.controller';

@Global()
@Module({
  controllers: [LogQueryController, LogDiagnosticsController],
  providers: [LoggerService, ShutdownService, LogArchiveService, LogHotStorageService, LogResourceMonitor],
  exports: [LoggerService, ShutdownService, LogArchiveService],
})
export class LoggerModule {}
