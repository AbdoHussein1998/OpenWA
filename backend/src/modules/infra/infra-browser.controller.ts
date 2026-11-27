import { Body, Controller, Get, Inject, Optional, Post } from '@nestjs/common';
import { InfraBrowserSwitchService, type BrowserSwitchStatus } from './infra-browser-switch.service';
import { ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { RequireRole, RequireUnscopedKey } from '../auth/decorators/auth.decorators';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import { BROWSER_V2_READINESS, type BrowserV2ReadinessProjection } from '../../engine/browser/compatibility/browser-v2-readiness-projection';
import { BROWSER_PACKAGE_STORE, type BrowserPackageStore } from '../../engine/browser/package-store';
import { sameBrowserReference } from '../../engine/browser/contracts/browser-package-reference';
import { BrowserManager } from '../../engine/browser/browser.manager';
import { BrowserValidationDto } from './dto/browser-validation.dto';
import {
  InfraBrowserService,
  type BrowserProbeResult,
  type BrowserSelectionView,
} from './infra-browser.service';
import {
  InfraBrowsersResponseDto,
  InfraBrowserProbeResponseDto,
} from './dto/infra-response.dto';

@ApiTags('infrastructure')
@Controller('infra')
@RequireUnscopedKey()
export class InfraBrowserController {
  constructor(
    private readonly browserManager: BrowserManager,
    private readonly browserService: InfraBrowserService,
    @Optional() private readonly browserSwitch?: InfraBrowserSwitchService,
    @Optional() @Inject(BROWSER_V2_READINESS) private readonly readiness?: BrowserV2ReadinessProjection | null,
    @Optional() @Inject(BROWSER_PACKAGE_STORE) private readonly packages?: BrowserPackageStore,
  ) {}

  @Get('browsers')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'List built-in and installed browser drivers; inspect restart-gated selection' })
  @ApiResponse({ status: 200, type: InfraBrowsersResponseDto })
  async getBrowsers(): Promise<{
    drivers: Array<{ type: string; displayName: string; source: 'built-in' | 'installed' } & BrowserProbeResult>;
    selection: BrowserSelectionView;
    switch?: BrowserSwitchStatus;
  }> {
    // Probe every built-in driver independently: no browser is selected or launched.
    const drivers = await Promise.all(this.browserManager.list().map(async driver => ({
      ...driver,
      ...(await this.browserService.probe({ type: driver.type })),
    })));
    return { drivers, selection: this.browserService.getSelection(),
      ...(this.browserSwitch ? { switch: this.browserSwitch.getStatus() } : {}),
    };
  }

  /** Additive API; legacy drivers/selection response remains unchanged. */
  @Get('browsers/catalog')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'List exact browser provider references and advisory readiness in one registry generation' })
  async getCatalog() {
    const snapshot = this.browserManager.snapshot();
    const entries = await Promise.all(snapshot.entries.map(async entry => {
      const ref = entry.descriptor.reference;
      if (ref.origin !== 'installed-package' || !this.readiness || !this.packages) return entry;
      try {
        const record = await this.packages.get(ref.providerId, ref.version);
        if (!record || !sameBrowserReference(record.reference, ref) || record.revision !== entry.revision)
          return { ...entry, reportStatus: 'stale' as const };
        const report = await this.readiness.view(record);
        return { ...entry, reportStatus: report.status, trustedReportAvailable: report.trustedReportAvailable,
          securityReadiness: report.securityReadiness, expiresAt: report.expiresAt,
          ...(report.reasonCode ? { reasonCode: report.reasonCode } : {}) };
      } catch { return { ...entry, reportStatus: 'blocked' as const, reasonCode: 'REPORT_READ_FAILED' }; }
    }));
    return { generation: snapshot.generation, entries,
      stale: snapshot !== this.browserManager.snapshot(),
      ...(snapshot.packageCatalogError ? { packageCatalogError: snapshot.packageCatalogError } : {}) };
  }

  @Post('browsers/validate')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiBody({ type: BrowserValidationDto })
  @ApiOperation({ summary: 'Validate a browser executable on this backend host without starting it' })
  @ApiResponse({ status: 201, type: InfraBrowserProbeResponseDto })
  validateBrowser(@Body() input: BrowserValidationDto): Promise<BrowserProbeResult> {
    return this.browserService.probe(input);
  }
}
