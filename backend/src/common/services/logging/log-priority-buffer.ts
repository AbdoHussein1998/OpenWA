import { AppLogLevel, LOG_LEVEL_ORDER } from './log-entry.interface';

export interface PendingLogRecord {
  readonly level: AppLogLevel;
  readonly day: string;
  readonly content: Buffer;
}

/** FIFO drain; under pressure evict the oldest record of the lowest lower severity.
 * Charge payload + conservative per-record bookkeeping allowance. In-flight records remain charged. */
export class LogPriorityBuffer {
  private nextId = 0;
  private readonly records = new Map<number, PendingLogRecord>();
  private readonly byLevel = LOG_LEVEL_ORDER.map(() => new Set<number>());
  private inFlight?: PendingLogRecord;
  bytes = 0;
  constructor(private readonly capacity: number, private readonly reserve: number,
    private readonly drop: (level: AppLogLevel) => void) {}
  private charge(record: PendingLogRecord): number { return record.content.length + 256; }
  get size(): number { return this.records.size + (this.inFlight ? 1 : 0); }
  peek(): PendingLogRecord | undefined { return this.records.values().next().value; }
  offer(record: PendingLogRecord): boolean {
    const rank = LOG_LEVEL_ORDER.indexOf(record.level);
    const limit = rank <= 2 ? this.capacity : this.capacity - this.reserve;
    const charge = this.charge(record);
    if (rank < 0 || charge > limit) { this.drop(record.level); return false; }
    // Avoid evicting anything if the incoming record cannot fit even after lower ranks are removed.
    let reclaimable = 0;
    if (this.bytes + charge > limit) {
      for (let i = LOG_LEVEL_ORDER.length - 1; i > rank; i--) {
        for (const id of this.byLevel[i]) {
          reclaimable += this.charge(this.records.get(id)!);
          if (this.bytes + charge - reclaimable <= limit) break;
        }
        if (this.bytes + charge - reclaimable <= limit) break;
      }
      if (this.bytes + charge - reclaimable > limit) { this.drop(record.level); return false; }
    }
    for (let i = LOG_LEVEL_ORDER.length - 1; i > rank && this.bytes + charge > limit; i--) {
      for (const id of this.byLevel[i]) {
        const old = this.records.get(id)!;
        this.records.delete(id); this.byLevel[i].delete(id);
        this.bytes -= this.charge(old); this.drop(old.level);
        if (this.bytes + charge <= limit) break;
      }
    }
    const id = ++this.nextId;
    this.records.set(id, record); this.byLevel[rank].add(id); this.bytes += charge;
    return true;
  }
  take(): PendingLogRecord | undefined {
    if (this.inFlight) throw new Error('log_record_already_in_flight');
    const first = this.records.entries().next().value;
    if (!first) return undefined;
    const [id, record] = first;
    this.records.delete(id); this.byLevel[LOG_LEVEL_ORDER.indexOf(record.level)].delete(id);
    this.inFlight = record;
    return record;
  }
  complete(): void {
    if (this.inFlight) this.bytes -= this.charge(this.inFlight);
    this.inFlight = undefined;
  }
}
