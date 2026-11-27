import { BadRequestException, Body, Controller, Delete, Get, HttpCode, NotFoundException, OnModuleDestroy, OnModuleInit, Param, Post, ServiceUnavailableException, StreamableFile } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { RequireRole, RequireUnscopedKey } from '../../../modules/auth/decorators/auth.decorators';
import { ApiKeyRole } from '../../../modules/auth/auth.levels.constants';
import { AuditService } from '../../../modules/audit/audit.service';
import { AuditAction } from '../../../modules/audit/entities/audit-log.entity';
import { getDiagnosticLogSettings } from './logging-settings';
import { logDiagnostics, parseDiagnosticRequest, type DiagnosticOverride } from './log-diagnostics';
import { logFlightRecorder } from './log-flight-recorder';
import { getResourceSample } from './log-resource-monitor';
import { LogHotStorageService } from './log-hot-storage.service';
import { buildSupportZip,collectSupportFiles,parseSupportExportRequest,type SupportExportRequest } from './log-support-export';

@ApiTags('infrastructure-logs')
@RequireUnscopedKey()
@RequireRole(ApiKeyRole.ADMIN)
@Controller('infra/logs')
export class LogDiagnosticsController implements OnModuleInit,OnModuleDestroy {
  private timer?:ReturnType<typeof setInterval>;
  private exporting=false;
  constructor(private readonly hot:LogHotStorageService,private readonly audit:AuditService){}
  onModuleInit():void{this.timer=setInterval(()=>{logDiagnostics.list();logFlightRecorder.status();},10000);this.timer.unref();}
  onModuleDestroy():void{if(this.timer)clearInterval(this.timer);}
  private async auditRequest(action:AuditAction,metadata:Record<string,unknown>):Promise<void>{
    // Require a durable audit record BEFORE the privileged action. No request payload in audit.
    try{if(!await this.audit.logInfo(action,{metadata}))throw Error('audit_unavailable');}
    catch{throw new ServiceUnavailableException('Diagnostic audit unavailable');}
  }
  @Get('diagnostics')
  diagnostics(){const cfg=getDiagnosticLogSettings();return {enabled:cfg.enabled,allowGlobal:cfg.allowGlobal,active:logDiagnostics.list(),flightRecorder:logFlightRecorder.status(),processId:process.pid};}
  @Post('diagnostics')
  async start(@Body() raw:unknown):Promise<DiagnosticOverride>{
    const cfg=getDiagnosticLogSettings();if(!cfg.enabled)throw new ServiceUnavailableException('Diagnostics disabled');
    let req;try{req=parseDiagnosticRequest(raw,cfg);}catch{throw new BadRequestException('Invalid diagnostic scope or duration');}
    await this.auditRequest(AuditAction.LOG_DIAGNOSTIC_REQUESTED,{...req,operation:'start'});
    try{return logDiagnostics.start(req);}catch{throw new BadRequestException('Diagnostic scope already active or capacity reached');}
  }
  @Delete('diagnostics/:id')
  @HttpCode(204)
  async stop(@Param('id') id:string):Promise<void>{
    if(!/^[a-f0-9-]{36}$/.test(id))throw new BadRequestException('Invalid diagnostic ID');
    await this.auditRequest(AuditAction.LOG_DIAGNOSTIC_REQUESTED,{diagnosticId:id,operation:'stop'});
    if(!logDiagnostics.stop(id))throw new NotFoundException('Diagnostic scope not active');
  }
  @Post('export')
  @HttpCode(200)
  async supportExport(@Body() raw:unknown):Promise<StreamableFile>{
    if(!getDiagnosticLogSettings().enabled)throw new ServiceUnavailableException('Diagnostics disabled');
    let req:SupportExportRequest;try{req=parseSupportExportRequest(raw);}catch{throw new BadRequestException('Invalid support export scope');}
    if(this.exporting)throw new ServiceUnavailableException('Support export busy');
    this.exporting=true;
    try{
      await this.auditRequest(AuditAction.LOG_SUPPORT_EXPORT_REQUESTED,{...req});
      let buffer:Buffer;try{buffer=await buildSupportZip(await collectSupportFiles(this.hot,req,Date.now(),getResourceSample()));}
      catch(e){if(e instanceof Error&&e.message==='incident_not_found')throw new NotFoundException('Incident not found or expired');throw new ServiceUnavailableException('Support export unavailable');}
      return new StreamableFile(buffer,{type:'application/zip',disposition:'attachment; filename="al-hakim-log-support.zip"',length:buffer.length});
    }finally{this.exporting=false;}
  }
}
