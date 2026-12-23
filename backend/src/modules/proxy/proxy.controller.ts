import type { Response } from 'express';
import { ProxyReconfigurationService, type ReconfigurationResult } from './proxy-reconfiguration.service';
import { ProxyOperationService } from './proxy-operation.service';
import { BadRequestException, ConflictException, Body, Controller, Delete, Get, HttpCode, Headers, Param, ParseIntPipe, ParseUUIDPipe, Patch, Post, Put, Res } from '@nestjs/common';
import { ApiResponse, ApiTags } from '@nestjs/swagger';
import { ApiCapability } from '../auth/capabilities/api-capability';
import { CurrentApiKey, RequireUnscopedKey } from '../auth/decorators/auth.decorators';
import { RequireCapability } from '../auth/decorators/capability.decorator';
import { AssignProxySessionsDto, AssignSessionProxyDto, CreateProxyDto, DeployProxyDto, ProxyCapacityDto, UpdateProxyDto } from './dto/proxy-request.dto';
import { ProxyDeletionAcceptedDto, ProxyDeploymentResponseDto, ProxyOperationDetailResponseDto, ProxyOperationResponseDto, ProxyResponseDto } from './dto/proxy-response.dto';
import { ProxyDeploymentService } from './proxy-deployment.service';
import { ProxyRegistryService } from './proxy-registry.service';
import { ProxyTestService } from './proxy-test.service';
import { ProxyAuditService } from './proxy-audit.service';
import { ApiKey } from '../auth/entities/api-key.entity';
import { ProxyFeatureGate } from './proxy-feature-gate';
import { ProxyReconcilerService } from './proxy-reconciler.service';

/** Registry, deployment, and gated durable proxy operations. */
@ApiTags('admin/proxies')
@Controller('admin')
@RequireUnscopedKey()
@ApiResponse({ status: 503, description: 'Proxy feature disabled or implementation not ready' })
export class ProxyController {
  constructor(private readonly gate: ProxyFeatureGate, private readonly registry: ProxyRegistryService,
    private readonly tests: ProxyTestService, private readonly audit: ProxyAuditService,
    private readonly deployment: ProxyDeploymentService, private readonly reconfiguration: ProxyReconfigurationService,
    private readonly operations: ProxyOperationService, private readonly reconciler: ProxyReconcilerService) {}

  @Get('proxies/capabilities')
  @RequireCapability(ApiCapability.PROXY_READ)
  capabilities() { return this.gate.capabilities(); }

  @Get('proxies/assignments')
  @RequireCapability(ApiCapability.PROXY_READ)
  assignments(): Promise<{sessionId:string;proxyId:string;runtimeActive?:boolean}[]> { this.gate.requireRegistry(); return this.registry.listAssignments(); }

  @Get('proxies')
  @RequireCapability(ApiCapability.PROXY_READ)
  @ApiResponse({ status: 200, type: [ProxyResponseDto] })
  list(): Promise<ProxyResponseDto[]> { this.gate.requireRegistry(); return this.registry.list(); }

  @Post('proxies')
  @RequireCapability(ApiCapability.PROXY_CREATE)
  @ApiResponse({ status: 201, type: ProxyResponseDto })
  async create(@Body() body: CreateProxyDto, @CurrentApiKey() actor: ApiKey): Promise<ProxyResponseDto> {
    this.gate.requireRegistry();
    const result = await this.registry.create(body); await this.audit.record('created',actor,{proxyId:result.id}); return result;
  }

  @Patch('proxies/:id')
  @RequireCapability(ApiCapability.PROXY_UPDATE)
  @ApiResponse({status:200,type:ProxyResponseDto})
  @ApiResponse({status:202,type:ProxyOperationResponseDto})
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() body: UpdateProxyDto, @CurrentApiKey() actor: ApiKey,
    @Headers('idempotency-key') idempotencyKey?: string, @Res() response?: Response): Promise<ProxyResponseDto | ProxyOperationResponseDto> {
    this.gate.requireRegistry();
    // PATCH may carry credentials. Do not store a plain password digest or silently promise replay.
    if (idempotencyKey !== undefined) throw new BadRequestException({code:'PROXY_EDIT_IDEMPOTENCY_UNSUPPORTED'});
    let synchronous: ProxyResponseDto | undefined;
    try {
      synchronous = await this.registry.update(id,body);
    } catch (error) {
      if (!(error instanceof ConflictException) || (error.getResponse() as {code?:string})?.code !== 'RECONCILIATION_NOT_ENABLED') throw error;
    }
    if (synchronous) {
      await this.audit.record('updated',actor,{proxyId:id});
      response?.status(200).json(synchronous);
      return synchronous;
    }
    this.gate.requireMutations();
    const result = await this.reconfiguration.updateBoundRoute(id,body,actor.id);
    if (result) {
      await this.acceptOperation(result,actor,id);
      response?.status(202).json(result.response);
      return result.response;
    }
    // The binding set may have changed between the two transactions. The registry
    // rechecks it under the same allocation lock; never bypass its bound-route guard.
    const updated = await this.registry.update(id,body);
    await this.audit.record('updated',actor,{proxyId:id});
    response?.status(200).json(updated);
    return updated;
  }

  @Post('proxies/:id/test')
  @HttpCode(200)
  @RequireCapability(ApiCapability.PROXY_TEST)
  async test(@Param('id', ParseUUIDPipe) id: string, @CurrentApiKey() actor: ApiKey) {
    this.gate.requireRegistry();
    const result = await this.tests.test(id,actor.id); await this.audit.record('tested',actor,{proxyId:id,errorCode:result.ok ? undefined : result.code}); return result;
  }

  @Post('proxies/:id/deploy')
  @RequireCapability(ApiCapability.PROXY_DEPLOY)
  @HttpCode(200)
  @ApiResponse({ status: 200, type: ProxyDeploymentResponseDto })
  @ApiResponse({ status: 202, type: ProxyOperationResponseDto })
  async deploy(@Param('id', ParseUUIDPipe) id: string, @Body() body: DeployProxyDto, @CurrentApiKey() actor: ApiKey,
    @Headers('idempotency-key') idempotencyKey?: string, @Res() response?: Response): Promise<ProxyDeploymentResponseDto | ProxyOperationResponseDto> {
    this.gate.requireRegistry();
    if (body.existingSessionIds?.length) {
      this.gate.requireMutations();
      const result = await this.reconfiguration.assign({actorId:actor.id,scope:'deploy',proxyId:id,
        sessionIds:body.existingSessionIds,startPolicy:body.startPolicy,capacity:body.capacity,idempotencyKey});
      await this.acceptOperation(result,actor,id);
      response?.status(202).json(result.response);
      return result.response;
    }
    const result = await this.deployment.deploy(id, body);
    if (result.changed) await this.audit.record('deployed', actor, { proxyId: result.response.id });
    response?.status(200).json(result.response);
    return result.response;
  }

  @Patch('proxies/:id/deployment')
  @RequireCapability(ApiCapability.PROXY_DEPLOY)
  @ApiResponse({ status: 200, type: ProxyDeploymentResponseDto })
  async capacity(@Param('id', ParseUUIDPipe) id: string, @Body() body: ProxyCapacityDto, @CurrentApiKey() actor: ApiKey): Promise<ProxyDeploymentResponseDto> {
    this.gate.requireRegistry();
    const result = await this.deployment.setCapacity(id, body);
    if (result.changed) await this.audit.record('updated', actor, { proxyId: result.response.id });
    return result.response;
  }

  @Post('proxies/:id/assign-sessions')
  @RequireCapability(ApiCapability.PROXY_ASSIGN)
  @HttpCode(202)
  async assign(@Param('id', ParseUUIDPipe) id: string, @Body() body: AssignProxySessionsDto,
    @CurrentApiKey() actor: ApiKey, @Headers('idempotency-key') idempotencyKey?: string): Promise<ProxyOperationResponseDto> {
    const offline = this.gate.requireAssignment(body.startPolicy);
    const result = await this.reconfiguration.assign({offline,actorId:actor.id,scope:'bulk',proxyId:id,sessionIds:body.sessionIds,startPolicy:body.startPolicy,idempotencyKey});
    await this.acceptOperation(result,actor,id);
    return result.response;
  }

  @Put('sessions/:id/proxy')
  @RequireCapability(ApiCapability.PROXY_ASSIGN)
  @HttpCode(202)
  async assignSession(@Param('id', ParseUUIDPipe) id: string, @Body() body: AssignSessionProxyDto,
    @CurrentApiKey() actor: ApiKey, @Headers('idempotency-key') idempotencyKey?: string): Promise<ProxyOperationResponseDto> {
    const offline = this.gate.requireAssignment(body.startPolicy);
    const result = await this.reconfiguration.assign({offline,actorId:actor.id,scope:'single',proxyId:body.proxyId,sessionIds:[id],startPolicy:body.startPolicy,idempotencyKey});
    await this.acceptOperation(result,actor,body.proxyId??undefined,id);
    return result.response;
  }

  private async acceptOperation(result: ReconfigurationResult, actor: ApiKey, proxyId?: string, sessionId?: string): Promise<void> {
    if (result.replayed) return;
    const ids = {proxyId,sessionId,operationId:result.response.id};
    await this.audit.record('accepted',actor,ids);
    if (result.response.status === 'COMPLETED') await this.audit.record('completed',undefined,ids);
    else void this.reconciler.tick();
  }

  @Delete('proxies/:id')
  @RequireCapability(ApiCapability.PROXY_DELETE)
  @HttpCode(202)
  @ApiResponse({ status: 202, type: ProxyDeletionAcceptedDto })
  async remove(@Param('id', ParseUUIDPipe) id: string, @CurrentApiKey() actor: ApiKey): Promise<ProxyDeletionAcceptedDto> {
    this.gate.requireRegistry();
    const result = await this.reconfiguration.deleteProxy(id,actor.id,() => this.gate.requireMutations());
    const ids = {proxyId:id,operationId:result.response.id};
    if (!result.replayed) {
      await this.audit.record('accepted',actor,ids);
      if (result.response.status === 'COMPLETED') await this.audit.record('completed',undefined,ids);
      else void this.reconciler.tick();
    }
    return {operationId:ids.operationId,affectedCount:result.response.affectedCount,status:'accepted'};
  }

  // Administrative target, not a session-scoped route eligible for owner forwarding.
  @Post('proxy-operations/:operationId/sessions/:targetId/retry/:expectedAttempts')
  @RequireCapability(ApiCapability.PROXY_ASSIGN)
  @HttpCode(202)
  retryOperation(@Param('operationId', ParseUUIDPipe) operationId: string,
    @Param('targetId', ParseUUIDPipe) sessionId: string,
    @Param('expectedAttempts', ParseIntPipe) expectedAttempts: number, @CurrentApiKey() actor: ApiKey) {
    this.gate.requireRegistry();
    return this.reconciler.requestRetry(operationId,sessionId,expectedAttempts,actor);
  }

  @Get('proxy-operations/:operationId')
  @RequireCapability(ApiCapability.PROXY_READ)
  @ApiResponse({ status: 200, type: ProxyOperationDetailResponseDto })
  operation(@Param('operationId', ParseUUIDPipe) id: string): Promise<ProxyOperationDetailResponseDto> { this.gate.requireRegistry(); return this.operations.get(id); }
}
