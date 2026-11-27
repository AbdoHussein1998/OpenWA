import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Matches, IsOptional, IsString, MaxLength } from 'class-validator';
import type { BrowserType } from '../../../engine/browser/browser.types';

/** Filesystem-only preflight; sending this DTO never changes a session or config. */
export class BrowserValidationDto {
  @ApiProperty({ example: 'chromium', description: 'Registered browser driver id' })
  @Matches(/^[a-z][a-z0-9-]{0,39}$/)
  type!: BrowserType;

  @ApiPropertyOptional({ description: 'Optional absolute executable path. Empty string uses driver discovery.' })
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  executablePath?: string;

  @ApiPropertyOptional({ description: 'Optional profile base path for syntax preflight only; no profile is opened.' })
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  profileBasePath?: string;
}
