import { randomUUID } from 'node:crypto';
import * as path from 'node:path';

const BASE = String.raw`\d{4}-\d{2}-\d{2}\.[a-zA-Z0-9_-]+\.[0-9a-f-]{36}`;
const LEGACY = new RegExp(`^${BASE}\\.ndjson$`);
const SEGMENT = new RegExp(`^${BASE}\\.[0-9a-f-]{36}\\.ndjson$`);
export function isSealedLogFile(name: string): boolean { return LEGACY.test(name) || SEGMENT.test(name); }
export function isOpenLogFile(name: string): boolean { return name.endsWith('.open') && SEGMENT.test(name.slice(0, -5)); }
export function isQuarantinedLogFile(name: string): boolean { return name.endsWith('.quarantine') && isSealedLogFile(name.slice(0, -11)); }
export function isPendingArchiveFile(name: string, today: string): boolean {
  return isSealedLogFile(name) && name.slice(0, 10) < today;
}
export function newLogSegment(directory: string, day: string, instanceId: string, bootId: string) {
  const sealed = path.join(directory, `${day}.${instanceId}.${bootId}.${randomUUID()}.ndjson`);
  return { sealed, open: sealed + '.open', quarantine: sealed + '.quarantine' };
}
