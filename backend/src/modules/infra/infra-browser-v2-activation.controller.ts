import { Body, Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean } from 'class-validator';
import { RequireRole, RequireUnscopedKey } from '../auth/decorators/auth.decorators';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import { InfraBrowserV2ActivationService } from './infra-browser-v2-activation.service';

export class BrowserV2MaintenanceDto {
  @IsBoolean()
  singleNodeConfirmed!: boolean;
}

@ApiTags('infrastructure')
// Transitional recovery-only surface; new switches must use the unified API.
@Controller('infra/browsers/plugins/switch')
@RequireUnscopedKey()
export class InfraBrowserV2ActivationController {
  constructor(private readonly switches: InfraBrowserV2ActivationService) {}

  @Get('status')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Inspect exact-version switch journal, restart pin, and committed package' })
  status() { return this.switches.status(); }

  @Post('verify')
  @RequireRole(ApiKeyRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Commit active version only after live WhatsApp READY recovery' })
  verify() { return this.switches.verify(); }

  @Post('rollback')
  @RequireRole(ApiKeyRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Drain current sessions and restart on previous pinned provider' })
  rollback(@Body() body: BrowserV2MaintenanceDto) {
    return this.switches.rollback(body.singleNodeConfirmed);
  }

  @Post('verify-rollback')
  @RequireRole(ApiKeyRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify restored WhatsApp sessions before committing rollback' })
  verifyRollback() { return this.switches.verifyRollback(); }

  @Post('clear-terminal')
  @RequireRole(ApiKeyRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Clear terminal switch journal only when all sessions are stopped' })
  clearTerminal(@Body() body: BrowserV2MaintenanceDto) {
    return this.switches.clearTerminal(body.singleNodeConfirmed);
  }
}
