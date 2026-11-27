import type { ApplicationLogEntry, StructuredLogError } from './log-entry.interface';
import { CANONICAL_LOG_KEYS } from './log-event-types';
import { truncateLogBytes } from './log-sanitizer';

export const MAX_LOG_ENTRY_BYTES = 32 * 1024;
const fits = (entry: ApplicationLogEntry): boolean => Buffer.byteLength(JSON.stringify(entry)) + 1 <= MAX_LOG_ENTRY_BYTES;

/** Bound once before fanout. Writer also applies this to direct callers defensively. */
export function boundLogEntry(entry: ApplicationLogEntry): ApplicationLogEntry {
  if (fits(entry)) return entry;
  const reduced = Object.fromEntries(Object.entries(entry).filter(([key]) => CANONICAL_LOG_KEYS.has(key))) as unknown as ApplicationLogEntry;
  reduced.metadata = { truncated: true };
  delete reduced.trace; // duplicate of error.stack; preserve the canonical error first
  if (fits(reduced)) return reduced;
  const shrink = (error: StructuredLogError, depth = 0): StructuredLogError => ({
    ...error,
    ...(error.stack ? { stack: truncateLogBytes(error.stack, depth === 0 ? 4096 : 512) } : {}),
    ...(error.cause ? { cause: shrink(error.cause, depth + 1) } : {}),
    truncated: true,
  });
  if (reduced.error) reduced.error = shrink(reduced.error);
  if (fits(reduced)) return reduced;
  // The normalized envelope is small; keep the root error even with pathological escaping.
  if (reduced.error) reduced.error = { name: reduced.error.name, code: reduced.error.code, message: truncateLogBytes(reduced.error.message ?? '', 512), truncated: true };
  return reduced;
}
