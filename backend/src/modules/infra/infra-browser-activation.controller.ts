import { Body, Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString, Matches } from 'class-validator';
import { RequireRole, RequireUnscopedKey } from '../auth/decorators/auth.decorators';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import { BrowserRollbackDto } from './dto/browser-switch.dto';
import { InfraBrowserActivationService } from './infra-browser-activation.service';

export class UnifiedBrowserActivateDto {
  @IsIn(['built-in', 'installed-package']) origin!: 'built-in' | 'installed-package';
  @Matches(/^[a-z][a-z0-9-]{2,39}$/) providerId!: string;
  @IsString() version!: string;
  @IsOptional() @Matches(/^[a-f0-9]{64}$/) artifactSha256?: string;
  @IsIn(['copy', 'fresh']) mode!: 'copy' | 'fresh';
  @IsBoolean() singleNodeConfirmed!: boolean;
  @IsBoolean() acknowledgeFeatureWarnings!: boolean;
}

@ApiTags('infrastructure')
@Controller('infra/browsers')
@RequireUnscopedKey()
@RequireRole(ApiKeyRole.ADMIN)
export class InfraBrowserActivationController {
  constructor(private readonly activation: InfraBrowserActivationService) {}
  @Get('activation/status')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Inspect both durable activation strategies' })
  status() { return this.activation.status(); }
  @Post('activate') @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.ADMIN)
  activate(@Body() body: UnifiedBrowserActivateDto) {
    return this.activation.activate({ origin: body.origin, providerId: body.providerId,
      version: body.version, artifactSha256: body.artifactSha256 }, body.singleNodeConfirmed,
      body.mode, body.acknowledgeFeatureWarnings);
  }
  @Post('activation/verify') @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.ADMIN)
  verify() { return this.activation.verify(); }
  @Post('activation/clear-terminal') @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.ADMIN)
  clearTerminal(@Body() body: BrowserRollbackDto) { return this.activation.clearTerminal(body.singleNodeConfirmed); }
  @Post('rollback') @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.ADMIN)
  rollback(@Body() body: BrowserRollbackDto) { return this.activation.rollback(body.singleNodeConfirmed); }
}
