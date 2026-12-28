import { BadRequestException } from '@nestjs/common';
import { isEnvPinned } from '../../config/env-precedence';
import type { MediaConfigDto } from './dto/save-config.dto';
import type { InfraConfigMediaDto } from './dto/infra-response.dto';

const keys = {
  downloadEnabled: 'MEDIA_DOWNLOAD_ENABLED',
  onDemand: 'CHAT_MEDIA_ON_DEMAND',
  timeoutMs: 'MEDIA_DOWNLOAD_TIMEOUT_MS',
  maxBytes: 'MEDIA_DOWNLOAD_MAX_BYTES',
  concurrency: 'INBOUND_MEDIA_CONCURRENCY',
  archiveEnabled: 'CHAT_MEDIA_ARCHIVE_ENABLED',
  archiveOutbound: 'CHAT_MEDIA_ARCHIVE_OUTBOUND',
  archiveMaxBytes: 'CHAT_MEDIA_ARCHIVE_MAX_BYTES',
  retentionDays: 'CHAT_MEDIA_ARCHIVE_TTL_DAYS',
} as const;
const fields = Object.keys(keys) as (keyof typeof keys)[];

function values(read: (key: string) => string | undefined) {
  const number = (key: string, fallback: number) => {
    const n = Number.parseInt(read(key) ?? '', 10);
    return Number.isInteger(n) && n > 0 ? n : fallback;
  };
  return {
    downloadEnabled: !['false', '0', 'no'].includes((read(keys.downloadEnabled) ?? '').trim().toLowerCase()),
    onDemand: read(keys.onDemand) === 'true',
    timeoutMs: number(keys.timeoutMs, 30_000),
    maxBytes: number(keys.maxBytes, 50 * 1024 * 1024),
    concurrency: number(keys.concurrency, 4),
    archiveEnabled: read(keys.archiveEnabled) === 'true',
    archiveOutbound: read(keys.archiveOutbound) === 'true',
    archiveMaxBytes: number(keys.archiveMaxBytes, 25 * 1024 * 1024),
    retentionDays: number(keys.retentionDays, 0),
  };
}

export function readMediaSection(effective: (key: string) => string | undefined): InfraConfigMediaDto {
  const saved = values(effective);
  const live = values(key => process.env[key]);
  return {
    ...saved,
    pinned: fields.filter(field => isEnvPinned(keys[field])),
    pendingRestart: fields.some(field => saved[field] !== live[field]),
  };
}

export function applyMediaSection(
  media: MediaConfigDto,
  existing: Record<string, string>,
  updates: Record<string, string>,
): void {
  for (const field of fields) {
    const value = media[field];
    if (value === undefined) continue;
    const key = keys[field];
    if (isEnvPinned(key)) throw new BadRequestException(key + ' is managed by startup configuration.');
    updates[key] = String(value);
  }

  // Retention runs even when new archive writes are disabled. Zero means unlimited.
  const days = media.retentionDays;
  const previous = values(key => existing[key]).retentionDays;
  if (days && (!previous || days < previous) && media.acknowledgeRetentionReduction !== true) {
    throw new BadRequestException('Confirm deletion of older archived media before reducing retention.');
  }
}
