import { Body, Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { InfraBrowserSwitchResultDto, InfraBrowserSwitchStatusDto } from './dto/infra-response.dto';
import { RequireRole, RequireUnscopedKey } from '../auth/decorators/auth.decorators';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import { BrowserRollbackDto } from './dto/browser-switch.dto';
import { InfraBrowserSwitchService } from './infra-browser-switch.service';

@ApiTags('infrastructure')
// Transitional recovery-only surface; new switches must use the unified API.
@Controller('infra/browsers/switch')
@RequireUnscopedKey()
export class InfraBrowserSwitchController {
  constructor(private readonly switches: InfraBrowserSwitchService) {}

  @Get('status')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Inspect durable browser switch journal and boot confirmation state' })
  @ApiResponse({ status: 200, type: InfraBrowserSwitchStatusDto })
  status() { return this.switches.getStatus(); }

  @Post('verify')
  @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Verify formerly READY sessions recovered on the selected browser' })
  @ApiResponse({ status: 200, type: InfraBrowserSwitchStatusDto })
  verify() { return this.switches.verify(); }

  @Post('verify-rollback')
  @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.ADMIN)
  verifyRollback() { return this.switches.verifyRollback(); }

  @Post('rollback')
  @HttpCode(HttpStatus.OK)
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiBody({ type: BrowserRollbackDto })
  @ApiOperation({ summary: 'Drain sessions, restore previous browser config, and request controlled restart' })
  @ApiResponse({ status: 200, type: InfraBrowserSwitchResultDto })
  rollback(@Body() body: BrowserRollbackDto) {
    return this.switches.rollback(body.singleNodeConfirmed);
  }
}
