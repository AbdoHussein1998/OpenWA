import { BadRequestException, Body, CanActivate, Controller, Delete, ExecutionContext, Get, Headers, Injectable, Param, PayloadTooLargeException, Post, Req, ServiceUnavailableException, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequireRole, RequireUnscopedKey } from '../auth/decorators/auth.decorators';
import { ApiKeyRole } from '../auth/entities/api-key.entity';
import type { Request } from 'express';
import { wasBrowserUploadAdmitted } from '../../config/browser-upload-admission';
import { BrowserPackageInstallError } from '../../engine/browser/package-install/browser-package-v2.schema';
import { BrowserV3UploadStorage, type UploadReceipt } from '../../engine/browser/package-install/browser-v3-upload-spool';
import { InfraBrowserV2PackagesService } from './infra-browser-v2-packages.service';
import { createLogger } from '../../common/services/logger.service';

const uploadLogger = createLogger('BrowserPluginUpload');
const reportCleanupFailure = () => uploadLogger.warn('Browser upload cleanup failed; offline spool recovery may be required', { reasonCode: 'UPLOAD_SPOOL_CLEANUP_FAILED' });

// HTTP status translation belongs at the transport boundary, not in the filesystem spool.
class BrowserUploadHttpStorage extends BrowserV3UploadStorage {
  override _handleFile(...[request, file, callback]: Parameters<BrowserV3UploadStorage['_handleFile']>): void {
    super._handleFile(request, file, (error, receipt) => {
      if (error instanceof BrowserPackageInstallError) {
        if (error.code === 'UPLOAD_SIZE_EXCEEDED') {
          callback(new PayloadTooLargeException({ code: error.code, message: 'Browser plugin ZIP exceeds the file size limit' }));
          return;
        }
        if (['UPLOAD_SPOOL_FULL', 'UPLOAD_SPOOL_SPACE_INSUFFICIENT', 'UPLOAD_SPOOL_WINDOWS_ACL_NOT_CERTIFIED', 'UPLOAD_SPOOL_UNSAFE', 'UPLOAD_SPOOL_SYNC_FAILED', 'UPLOAD_SPOOL_CLEANUP_FAILED'].includes(error.code)) {
          if (error.code === 'UPLOAD_SPOOL_FULL') (request as Request).res?.setHeader('Retry-After', '1');
          callback(new ServiceUnavailableException({ code: error.code, message: 'Browser plugin upload storage is unavailable' }));
          return;
        }
        if (['UPLOAD_ABORTED', 'UPLOAD_SPOOL_INCOMPLETE', 'UPLOAD_SPOOL_INVALID_RECEIPT'].includes(error.code)) {
          callback(new BadRequestException({ code: error.code, message: 'Browser plugin upload was interrupted or incomplete' }));
          return;
        }
      }
      if (error && ['ENOSPC', 'EDQUOT', 'EACCES', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        callback(new ServiceUnavailableException({ code: 'UPLOAD_SPOOL_STORAGE_UNAVAILABLE' }));
        return;
      }
      callback(error, receipt);
    });
  }
}
const largeSpool = new BrowserUploadHttpStorage(undefined, reportCleanupFailure);

/** Runs after global API-key guards and before the file interceptor opens the private spool. */
@Injectable()
export class BrowserPluginUploadAdmissionGuard implements CanActivate {
  constructor(private readonly packages: InfraBrowserV2PackagesService) {}
  canActivate(context: ExecutionContext): boolean {
    if (!wasBrowserUploadAdmitted(context.switchToHttp().getRequest<Request>()))
      throw new ServiceUnavailableException({ code: 'UPLOAD_ADMISSION_REQUIRED', message: 'Use the canonical browser plugin upload route' });
    if (!this.packages.installationSettings().installationEnabled)
      throw new ServiceUnavailableException({ code: 'PLUGIN_INSTALL_DISABLED' });
    return true;
  }
}

/** Single streamed browser-package upload API. Catalog intake is a separate approved source. */
@ApiTags('infrastructure')
@Controller('infra/browsers/plugins')
@RequireUnscopedKey()
export class InfraBrowserV2PackagesController {
  constructor(private readonly packages: InfraBrowserV2PackagesService) {}

  @Post('install')
  @RequireRole(ApiKeyRole.ADMIN)
  @UseGuards(BrowserPluginUploadAdmissionGuard)
  @UseInterceptors(FileInterceptor('file', { storage: largeSpool,
    // Busboy signals truncation when the limit is reached, so allow the exact ZIP cap;
    // the spool itself rejects any byte above it. No extra form fields are accepted.
    limits: { fileSize: largeSpool.spool.maxUploadBytes + 1, files: 1, fields: 0, parts: 2, fieldNameSize: 32 } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', required: ['file'], properties: {
    file: { type: 'string', format: 'binary', description: 'Signed V3 browser plugin ZIP' },
  } } })
  @ApiOperation({ summary: 'Install a signed V3 browser plugin and automatically check readiness; never activates it' })
  async install(@UploadedFile() file: { path?: string; spoolSlot?: string; spoolToken?: string } | undefined,
    @Headers('idempotency-key') key?: string, @Req() request?: Request) {
    const location = file?.path;
    if (!location || !file?.spoolSlot || !file.spoolToken)
      return { kind: 'package' as const, ...await this.packages.installFile(undefined, key) };
    let owned: UploadReceipt;
    try {
      if (!request) throw new BrowserPackageInstallError('UPLOAD_SPOOL_INVALID_RECEIPT');
      owned = largeSpool.takeOwnership(request, file);
    } catch {
      throw new BadRequestException({ code: 'UPLOAD_SPOOL_INVALID_RECEIPT' });
    }
    try {
      const result = await this.packages.installFile(owned.path, key);
      return { kind: 'package' as const, ...result };
    } finally {
      // The durable job is already independent of the spool. A cleanup failure
      // must not turn a successful enqueue into an ambiguous HTTP failure or mask
      // the original validation error. Retain the failed slot for offline recovery.
      try { largeSpool.spool.release(owned.path, owned.spoolSlot, owned.spoolToken); }
      catch { reportCleanupFailure(); }
    }
  }

  @Get('catalog')
  @RequireRole(ApiKeyRole.ADMIN)
  catalog() { return this.packages.catalog(); }

  @Get('settings')
  @RequireRole(ApiKeyRole.ADMIN)
  settings() { return this.packages.installationSettings(); }

  @Post('settings')
  @RequireRole(ApiKeyRole.ADMIN)
  updateSettings(@Body() body: Parameters<InfraBrowserV2PackagesService['updateInstallationSettings']>[0]) {
    return this.packages.updateInstallationSettings(body);
  }

  @Post('publishers/:id/keys')
  @RequireRole(ApiKeyRole.ADMIN)
  addPublisherKey(@Param('id') id: string, @Body() body: Parameters<InfraBrowserV2PackagesService['addPublisherKey']>[1]) {
    return this.packages.addPublisherKey(id, body);
  }

  @Post('publishers/:id/keys/:keyId/status')
  @RequireRole(ApiKeyRole.ADMIN)
  updatePublisherKey(@Param('id') id: string, @Param('keyId') keyId: string,
    @Body() body: Parameters<InfraBrowserV2PackagesService['updatePublisherKey']>[2]) {
    return this.packages.updatePublisherKey(id, keyId, body);
  }

  @Get('publishers')
  @RequireRole(ApiKeyRole.ADMIN)
  publishers() { return this.packages.publishers(); }

  @Post('publishers')
  @RequireRole(ApiKeyRole.ADMIN)
  enrollPublisher(@Body() body: Parameters<InfraBrowserV2PackagesService['enrollPublisher']>[0]) {
    return this.packages.enrollPublisher(body);
  }

  @Post('publishers/:id/revoke')
  @RequireRole(ApiKeyRole.ADMIN)
  revokePublisher(@Param('id') id: string, @Body() body: { confirmed?: boolean }) {
    return this.packages.revokePublisher(id, body?.confirmed === true);
  }

  @Post('install/catalog')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Enqueue an allowlisted, digest-pinned V3 HTTPS catalog release' })
  installCatalog(@Body() body: { catalogId?: string }, @Headers('idempotency-key') key?: string) {
    return this.packages.installCatalog(body?.catalogId, key);
  }

  @Get()
  @RequireRole(ApiKeyRole.ADMIN)
  list() { return this.packages.list(); }

  @Get('capabilities')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Browser plugin management capabilities; never grants authorization or activation' })
  capabilities() { return this.packages.capabilities(); }

  @Get(':id/versions/:version/compatibility')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Safe version-specific compatibility status (unverified until trusted reader is wired)' })
  compatibility(@Param('id') id: string, @Param('version') version: string) {
    return this.packages.compatibility(id, version);
  }

  @Get(':id/versions/:version/activation-preview')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Read-only exact-version activation preview; never switches browsers' })
  activationPreview(@Param('id') id: string, @Param('version') version: string) {
    return this.packages.activationPreview(id, version);
  }

  @Get('jobs/:jobId')
  @RequireRole(ApiKeyRole.ADMIN)
  status(@Param('jobId') id: string) { return this.packages.status(id); }

  @Post('jobs/:jobId/cancel')
  @RequireRole(ApiKeyRole.ADMIN)
  cancel(@Param('jobId') id: string) { return this.packages.cancel(id); }

  @Post(':id/versions/:version/verify')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Run independent signed-artifact and owned-CDP compatibility verification' })
  verify(@Param('id') id: string, @Param('version') version: string) {
    return this.packages.verify(id, version);
  }

  @Post(':id/versions/:version/recheck')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Recheck exact V3 artifact and current readiness without reupload, execution or activation' })
  recheckV3(@Param('id') id: string, @Param('version') version: string, @Body() body: { artifactSha256?: string }) {
    return this.packages.recheckV3(id, version, body?.artifactSha256);
  }

  @Get(':id/versions/:version/preflight')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Re-verify signed installed artifact and host prerequisites. Does not launch.' })
  preflight(@Param('id') id: string, @Param('version') version: string) {
    return this.packages.preflight(id, version);
  }

  @Post(':id/versions/:version/prepare')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Prepare verified native entrypoint permissions; activation remains disabled.' })
  prepare(@Param('id') id: string, @Param('version') version: string) {
    return this.packages.preflight(id, version, true);
  }

  @Post(':id/:version/disable')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Disable an unprotected exact package version; retain artifact and profiles' })
  disable(@Param('id') id: string, @Param('version') version: string, @Body() body: { artifactSha256?: string }) {
    return this.packages.lifecycle(id, version, body?.artifactSha256, 'disable');
  }

  @Post(':id/:version/enable')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Revalidate a disabled signed V3 package without activating it' })
  enable(@Param('id') id: string, @Param('version') version: string, @Body() body: { artifactSha256?: string }) {
    return this.packages.lifecycle(id, version, body?.artifactSha256, 'enable');
  }

  @Delete(':id/:version')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Request removal of an unprotected version; physical garbage collection is deferred' })
  remove(@Param('id') id: string, @Param('version') version: string, @Headers('x-artifact-sha256') hash?: string) {
    return this.packages.lifecycle(id, version, hash, 'remove');
  }

  @Post(':id/:version/cleanup-staging')
  @RequireRole(ApiKeyRole.ADMIN)
  @ApiOperation({ summary: 'Clean old staging files for an unprotected inactive version only' })
  cleanupStaging(@Param('id') id: string, @Param('version') version: string, @Body() body: { artifactSha256?: string }) {
    return this.packages.lifecycle(id, version, body?.artifactSha256, 'cleanup');
  }

  @Get(':id/versions')
  @RequireRole(ApiKeyRole.ADMIN)
  versions(@Param('id') id: string) { return this.packages.versions(id); }
}
