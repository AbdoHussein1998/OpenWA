import type { Response } from 'express';
import { statisticsRange, timelineFilters, validLogId } from './log-admin-query';
import { serveLiveFeed } from './log-live-feed';
import { BadRequestException, Controller, Get, NotFoundException, Param, Query, StreamableFile, ServiceUnavailableException, Optional, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Readable } from 'node:stream';
import { RequireRole, RequireUnscopedKey } from '../../../modules/auth/decorators/auth.decorators';
import { ApiKeyRole } from '../../../modules/auth/auth.levels.constants';
import { LogHotStorageService } from './log-hot-storage.service';
import { parseHotQuery, type HotQuery } from './log-hot-query';
import { parseIncidentQuery, incidentIdValid, incidentLimit, type IncidentQuery } from './log-incident-query';
import { LogArchiveService } from './log-archive.service';
import { getRetentionDays } from './logging-settings';

function validDay(day: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day + 'T00:00:00.000Z')))
    throw new BadRequestException('dateUtc must be a valid YYYY-MM-DD UTC date');
  return day;
}
function validLimit(raw?: string): number {
  if (!raw) return 200;
  if (!/^\d{1,4}$/.test(raw) || Number(raw) < 1 || Number(raw) > 1000)
    throw new BadRequestException('limit must be between 1 and 1000');
  return Number(raw);
}
function validIdentifier(raw?: string): string | undefined {
  if (raw === undefined) return undefined;
  if (!/^[a-zA-Z0-9_.:-]{1,160}$/.test(raw)) throw new BadRequestException('Invalid identifier filter');
  return raw;
}

@ApiTags('infrastructure-logs')
@RequireUnscopedKey()
@RequireRole(ApiKeyRole.ADMIN)
@Controller('infra/logs')
export class LogQueryController {
  constructor(private readonly logs: LogArchiveService, @Optional() private readonly hot?: LogHotStorageService) {}

  @Get()
  @ApiOperation({ summary: 'Search operational logs in the shared application database (admin-only)' })
  async search(@Query() raw: Record<string, unknown>) {
    if (!this.hot) throw new ServiceUnavailableException('Log storage unavailable');
    let query: HotQuery;
    try {
      query = parseHotQuery(raw, this.hot.settings.retentionHours, Date.now(), getRetentionDays() * 24);
    } catch {
      throw new BadRequestException('Invalid log filters, cursor or UTC time range');
    }
    try { return await this.hot.search(query); }
    catch { throw new ServiceUnavailableException('Log storage unavailable or busy'); }
  }

  private activeStreams=0;
  @Get('statistics')
  async statistics(@Query() raw:Record<string,unknown>){
    if(!this.hot)throw new ServiceUnavailableException('Log storage unavailable');
    let q:HotQuery;
    try{q=statisticsRange(raw,this.hot.settings.retentionHours,Date.now(),getRetentionDays()*24);}
    catch{throw new BadRequestException('Invalid statistics time range');}
    try{return await this.hot.statistics(q.from,q.to);}catch{throw new ServiceUnavailableException('Log statistics unavailable');}
  }
  @Get('events/:eventId')
  async event(@Param('eventId') id:string){
    if(!validLogId(id))throw new BadRequestException('Invalid event ID');
    if(!this.hot)throw new ServiceUnavailableException('Hot log index unavailable');
    let event;try{event=await this.hot.eventDetail(id);}catch{throw new ServiceUnavailableException('Log event lookup unavailable');}
    if(!event)throw new NotFoundException('Log event not found or expired');return event;
  }
  private timeline(raw:Record<string,unknown>,field:'sessionId'|'requestId'|'correlationId',id:string){
    let filters:Record<string,unknown>;try{filters=timelineFilters(raw,field,id);}catch{throw new BadRequestException('Invalid timeline identifier');}
    return this.search(filters);
  }
  @Get('sessions/:id')
  sessionTimeline(@Param('id') id:string,@Query() raw:Record<string,unknown>){return this.timeline(raw,'sessionId',id);}
  @Get('requests/:id')
  requestTimeline(@Param('id') id:string,@Query() raw:Record<string,unknown>){return this.timeline(raw,'requestId',id);}
  @Get('correlations/:id')
  correlationTimeline(@Param('id') id:string,@Query() raw:Record<string,unknown>){return this.timeline(raw,'correlationId',id);}
  @Get('stream')
  async stream(@Res() res:Response):Promise<void>{
    if(!this.hot||this.activeStreams>=2)throw new ServiceUnavailableException('Live logging unavailable or busy');
    this.activeStreams++;
    try{
      let feed;try{feed=await this.hot.openLiveFeed();}catch{throw new ServiceUnavailableException('Live logging index unavailable');}
      if(res.destroyed||res.writableEnded)return;
      res.setHeader('Content-Type','text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control','no-store, no-transform');res.setHeader('X-Accel-Buffering','no');
      res.flushHeaders();await serveLiveFeed(res,feed);
    }finally{this.activeStreams--;}
  }

  @Get('status')
  @ApiOperation({ summary: 'Logging archive health, retention, backlog and latest archive status' })
  async status() { return { ...await this.logs.status(), ...(this.hot ? { hotStorage: this.hot.status() } : {}) }; }

  @Get('incidents')
  @ApiOperation({ summary: 'List derived operational incidents (admin-only)' })
  async incidents(@Query() raw:Record<string,unknown>) {
    if(!this.hot)throw new ServiceUnavailableException('Incident index unavailable');
    let query:IncidentQuery;try{query=parseIncidentQuery(raw);}catch{throw new BadRequestException('Invalid incident filters or cursor');}
    try{return await this.hot.listIncidents(query);}catch{throw new ServiceUnavailableException('Incident index unavailable or busy');}
  }
  @Get('incidents/:incidentId')
  @ApiOperation({ summary: 'Incident summary and bounded structured evidence (admin-only)' })
  async incident(@Param('incidentId') id:string,@Query('limit') raw?:string) {
    if(!incidentIdValid(id))throw new BadRequestException('Invalid incident ID');
    let limit:number;try{limit=incidentLimit(raw,100);}catch{throw new BadRequestException('Invalid evidence limit');}
    if(!this.hot)throw new ServiceUnavailableException('Incident index unavailable');
    let result;try{result=await this.hot.getIncident(id,limit);}catch{throw new ServiceUnavailableException('Incident index unavailable or busy');}
    if(!result)throw new NotFoundException('Incident not found or expired');return result;
  }

  @Get('archives')
  @ApiOperation({ summary: 'List committed operational log archive records in the application database (not audit logs)' })
  archives(@Query('dateUtc') date?: string) { return this.logs.listArchives(date ? validDay(date) : undefined); }

  @Get('history')
  @ApiOperation({ summary: 'Search past sanitized operational log events in the application database by UTC date' })
  history(@Query('dateUtc') date?: string, @Query('limit') limit?: string,
    @Query('sessionId') sessionId?: string, @Query('incidentId') incidentId?: string) {
    if (!date) throw new BadRequestException('dateUtc is required');
    return this.logs.searchHistory(validDay(date), validLimit(limit), validIdentifier(sessionId), validIdentifier(incidentId));
  }

  @Get('archives/:archiveId/download')
  @ApiOperation({ summary: 'Stream a verified compressed NDJSON daily segment (admin-only)' })
  async download(@Param('archiveId') archiveId: string): Promise<StreamableFile> {
    if (!/^[a-fA-F0-9-]{36}$/.test(archiveId)) throw new BadRequestException('Invalid archive ID');
    const archive = await this.logs.getArchive(archiveId);
    if (!archive) throw new NotFoundException('Completed log archive not found');
    {
      try { if(!(await this.logs.verifyHotArchive(archive))) throw new Error('archive_invalid'); }
      catch { throw new ServiceUnavailableException('Log archive verification failed'); }
    }
    const stream = Readable.from(this.logs.compressedChunks(archive.id,archive));
    return new StreamableFile(stream, {
      type: 'application/gzip',
      disposition: `attachment; filename="al-hakim-${archive.dateUtc}-${archive.id}.ndjson.gz"`,
    });
  }
}
