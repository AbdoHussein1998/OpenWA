import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, writeFileSync } from 'node:fs';
import { recordSegmentOwner, clearSegmentOwner } from './log-segment-recovery';
import { newLogSegment } from './log-segment.manager';

/** Only already sanitized, bounded records from the central writer. No logger recursion.
 * A fresh exclusive file avoids racing asynchronous writes and permits atomic sealing. */
export function persistEmergencyRecord(directory: string, day: string, instanceId: string, bootId: string, content: Buffer): string {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const names = newLogSegment(directory, day, instanceId, bootId);
  recordSegmentOwner(names.open);
  const fd = openSync(names.open, 'wx', 0o600);
  try { writeFileSync(fd, content); fsyncSync(fd); }
  finally { closeSync(fd); }
  renameSync(names.open, names.sealed); clearSegmentOwner(names.open);
  return names.sealed;
}
