import { createHash } from 'node:crypto';
import { HOT_FILTER_COLUMNS } from './log-hot-storage.schema';
import { LOG_LEVEL_ORDER } from './log-entry.interface';
export type HotFilters = Partial<Record<keyof typeof HOT_FILTER_COLUMNS, string>>;
export interface HotCursor { from: number; to: number; snapshot: number; last: [number, string, number, string]; hash: string }
export interface HotQuery { from: number; to: number; limit: number; filters: HotFilters; hash: string; cursor?: HotCursor }
function invalid(): never { throw new Error('invalid_hot_log_query'); }
const id = /^[A-Za-z0-9_.+:-]{1,160}$/;
function timestamp(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) invalid();
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0,19) !== value.slice(0,19)) invalid();
  return ms;
}
export function parseHotQuery(raw: Record<string, unknown>, retentionHours: number, now = Date.now(), maxWindowHours = retentionHours): HotQuery {
  let cursor: HotCursor | undefined;
  if (raw.cursor !== undefined) {
    if (typeof raw.cursor !== 'string' || !/^[A-Za-z0-9_-]{1,2048}$/.test(raw.cursor)) invalid();
    try { cursor = JSON.parse(Buffer.from(raw.cursor, 'base64url').toString()) as HotCursor; } catch { invalid(); }
    if (!cursor || !Number.isSafeInteger(cursor.from) || !Number.isSafeInteger(cursor.to) ||
      !Number.isSafeInteger(cursor.snapshot) || cursor.snapshot < 0 || !Array.isArray(cursor.last) || cursor.last.length !== 4 ||
      !Number.isSafeInteger(cursor.last[0]) || typeof cursor.last[1] !== 'string' || cursor.last[1].length > 160 ||
      !Number.isSafeInteger(cursor.last[2]) || typeof cursor.last[3] !== 'string' || !id.test(cursor.last[3]) ||
      typeof cursor.hash !== 'string') invalid();
  }
  const filters: HotFilters = {};
  for (const key of Object.keys(HOT_FILTER_COLUMNS) as (keyof HotFilters)[]) {
    const v = raw[key]; if (v === undefined) continue;
    if (typeof v !== 'string' || !id.test(v)) invalid();
    filters[key] = v;
  }
  if (filters.level && !LOG_LEVEL_ORDER.some(l => l === filters.level)) invalid();
  if (filters.status && !['started','succeeded','failed','skipped'].includes(filters.status)) invalid();
  const hash = createHash('sha256').update(JSON.stringify(filters)).digest('hex');
  if (cursor && cursor.hash !== hash) invalid();
  if (raw.range !== undefined && raw.range !== '24h') invalid();
  if (raw.range !== undefined && (raw.from !== undefined || raw.to !== undefined)) invalid();
  if ((raw.from === undefined) !== (raw.to === undefined)) invalid();
  const to = raw.to !== undefined ? timestamp(raw.to) : cursor?.to ?? now;
  const from = raw.from !== undefined ? timestamp(raw.from) : cursor?.from ?? to - 86_400_000;
  const effectiveHours = Math.max(retentionHours, maxWindowHours);
  // Allow a small cursor grace window; retention can still expire between pages.
  if (from >= to || to > now + 1000 || from < now - effectiveHours * 3_600_000 - (cursor ? 300_000 : 1000) ||
    to - from > effectiveHours * 3_600_000 || (cursor && (from !== cursor.from || to !== cursor.to))) invalid();
  const limit = raw.limit === undefined ? 200 : Number(raw.limit);
  if (raw.limit !== undefined && (typeof raw.limit !== 'string' || !/^\d{1,4}$/.test(raw.limit))) invalid();
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) invalid();
  return { from, to, limit, filters, hash, cursor };
}
export function encodeHotCursor(cursor: HotCursor): string { return Buffer.from(JSON.stringify(cursor)).toString('base64url'); }
