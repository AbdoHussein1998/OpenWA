import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsObject, Matches, IsIn, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';
import { ToStrictBoolean, ToStrictNumber } from '../../../common/utils/strict-boolean';
import type { BrowserType } from '../../../engine/browser/browser.types';

/**
 * Body for PUT /infra/config (saveConfig). Every section is optional: an absent section leaves the
 * stored keys for that section untouched, and within a section an absent field leaves its stored
 * key untouched — a partial payload only changes what it explicitly carries.
 *
 * Booleans use @ToStrictBoolean (and poolSize @ToStrictNumber) because the global ValidationPipe
 * runs with enableImplicitConversion: a form-encoded body delivers scalars as strings, and
 * class-transformer's implicit cast turns ANY non-empty string — including 'false' — into `true`
 * before @IsBoolean() ever runs. Without the strict transform, saving the Infrastructure form
 * URL-encoded would persist 'true' for every unchecked toggle. Only 'true'/'false'/real booleans
 * are accepted; any other spelling is rejected 400.
 */
export class DatabaseConfigDto {
  @ApiProperty({ enum: ['sqlite', 'postgres'] })
  @IsIn(['sqlite', 'postgres'])
  type!: 'sqlite' | 'postgres';

  @ApiPropertyOptional()
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  builtIn?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  host?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  port?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  username?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  password?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  database?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  schema?: string;

  @ApiPropertyOptional()
  @ToStrictNumber()
  @IsOptional()
  @IsNumber()
  poolSize?: number;

  @ApiPropertyOptional()
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  sslEnabled?: boolean;

  @ApiPropertyOptional()
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  sslRejectUnauthorized?: boolean;
}

export class RedisConfigDto {
  @ApiPropertyOptional()
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional()
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  builtIn?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  host?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  port?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  password?: string;
}

export class QueueConfigDto {
  @ApiPropertyOptional()
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

export class StorageConfigDto {
  @ApiProperty({ enum: ['local', 's3'] })
  @IsIn(['local', 's3'])
  type!: 'local' | 's3';

  @ApiPropertyOptional()
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  builtIn?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  localPath?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  s3Bucket?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  s3Region?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  s3AccessKey?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  s3SecretKey?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  s3Endpoint?: string;
}

export class EngineConfigDto {
  @ApiPropertyOptional({ description: 'Registered built-in or installed browser driver; applies after restart.' })
  @IsOptional()
  @Matches(/^[a-z][a-z0-9-]{0,39}$/)
  browserType?: BrowserType;

  @ApiPropertyOptional({ description: 'Explicit browser executable; empty string clears override.' })
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  browserExecutablePath?: string;

  @ApiPropertyOptional({ description: 'Browser profile root; empty string clears override. Changing requires separate session safety checks.' })
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  browserProfileBasePath?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  type?: string;

  @ApiPropertyOptional()
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  headless?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  sessionDataPath?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  browserArgs?: string;
}

/** Archive capture is permanently TRACE (deepest); the form can change only console verbosity and DB retention. */
export class LoggingConfigDto {
  @ApiPropertyOptional({ description: 'Database log archive retention in days; 30 by default', minimum: 1, maximum: 365 })
  @ToStrictNumber()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  retentionDays?: number;

  @ApiPropertyOptional({ enum: ['fatal', 'error', 'warn', 'info', 'debug', 'verbose', 'trace'] })
  @IsOptional()
  @IsIn(['fatal', 'error', 'warn', 'info', 'debug', 'verbose', 'trace'])
  consoleLevel?: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'verbose' | 'trace';

  @ApiPropertyOptional({ description: 'Must be true when lowering retention, which deletes older committed archives on next scheduled cleanup.' })
  @ToStrictBoolean()
  @IsOptional()
  @IsBoolean()
  acknowledgeRetentionReduction?: boolean;
}

export class MediaConfigDto {
  @ApiPropertyOptional()
  @ToStrictBoolean()
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  downloadEnabled?: boolean;

  @ApiPropertyOptional()
  @ToStrictBoolean()
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  onDemand?: boolean;

  @ApiPropertyOptional({ minimum: 1, maximum: 300000 })
  @ToStrictNumber()
  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(1)
  @Max(300000)
  timeoutMs?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 524288000 })
  @ToStrictNumber()
  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(1)
  @Max(524288000)
  maxBytes?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 32 })
  @ToStrictNumber()
  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(1)
  @Max(32)
  concurrency?: number;

  @ApiPropertyOptional()
  @ToStrictBoolean()
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  archiveEnabled?: boolean;

  @ApiPropertyOptional()
  @ToStrictBoolean()
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  archiveOutbound?: boolean;

  @ApiPropertyOptional({ minimum: 1, maximum: 524288000 })
  @ToStrictNumber()
  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(1)
  @Max(524288000)
  archiveMaxBytes?: number;

  @ApiPropertyOptional({ minimum: 0, maximum: 36500 })
  @ToStrictNumber()
  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(0)
  @Max(36500)
  retentionDays?: number;

  @ApiPropertyOptional()
  @ToStrictBoolean()
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  acknowledgeRetentionReduction?: boolean;
}

export class SaveConfigDto {
  @ApiPropertyOptional({ type: () => MediaConfigDto })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => MediaConfigDto)
  media?: MediaConfigDto;

  @ApiPropertyOptional({ type: () => LoggingConfigDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => LoggingConfigDto)
  logging?: LoggingConfigDto;

  @ApiPropertyOptional({ type: () => DatabaseConfigDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => DatabaseConfigDto)
  database?: DatabaseConfigDto;

  @ApiPropertyOptional({ type: () => RedisConfigDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => RedisConfigDto)
  redis?: RedisConfigDto;

  @ApiPropertyOptional({ type: () => QueueConfigDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => QueueConfigDto)
  queue?: QueueConfigDto;

  @ApiPropertyOptional({ type: () => StorageConfigDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => StorageConfigDto)
  storage?: StorageConfigDto;

  @ApiPropertyOptional({ type: () => EngineConfigDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => EngineConfigDto)
  engine?: EngineConfigDto;
}
