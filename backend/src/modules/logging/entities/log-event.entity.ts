import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

import { bigintToNumberTransformer } from '../../message/entities/message.entity';
import { logRowIdColumnType } from './log-column-types';

/**
 * Operational application log events stored in the shared `data` database
 * (PostgreSQL in production, SQLite in single-file local mode), following the
 * same TypeORM entity style as `Session` and `Message`.
 *
 * All levels (`fatal` through `trace`) are persisted from the non-blocking
 * local NDJSON spool. Database retention is 6 months (via `pg_cron` TRUNCATE
 * when available, or rolling batched DELETE fallback).
 */
@Entity('log_events')
@Index('UQ_log_events_eventId', ['eventId'], { unique: true })
@Index('IDX_log_events_time', ['ts', 'bootId', 'sequenceNo', 'eventId'])
@Index('IDX_log_events_sessionId_ts', ['sessionId', 'ts'])
@Index('IDX_log_events_incidentId_ts', ['incidentId', 'ts'])
@Index('IDX_log_events_correlationId_ts', ['correlationId', 'ts'])
@Index('IDX_log_events_requestId_ts', ['requestId', 'ts'])
@Index('IDX_log_events_level_ts', ['level', 'ts'])
@Index('IDX_log_events_component_ts', ['component', 'ts'])
export class LogEvent {
  @PrimaryGeneratedColumn('increment', { type: logRowIdColumnType() })
  rowId!: number;

  @Column({ type: 'varchar', length: 160 })
  eventId!: string;

  @Column({ type: 'bigint', transformer: bigintToNumberTransformer })
  ts!: number;

  @Column({ type: 'varchar', length: 160 })
  bootId!: string;

  @Column({ type: 'integer' })
  sequenceNo!: number;

  @Column({ type: 'varchar', length: 16 })
  level!: string;

  @Column({ type: 'varchar', length: 160, nullable: true })
  component!: string | null;

  @Column({ type: 'varchar', length: 160, nullable: true })
  eventType!: string | null;

  @Column({ type: 'varchar', length: 160, nullable: true })
  sessionId!: string | null;

  @Column({ type: 'varchar', length: 160, nullable: true })
  incidentId!: string | null;

  @Column({ type: 'varchar', length: 160, nullable: true })
  correlationId!: string | null;

  @Column({ type: 'varchar', length: 160, nullable: true })
  requestId!: string | null;

  @Column({ type: 'varchar', length: 160, nullable: true })
  operationId!: string | null;

  @Column({ type: 'varchar', length: 160, nullable: true })
  engineGenerationId!: string | null;

  @Column({ type: 'varchar', length: 160, nullable: true })
  connectionAttemptId!: string | null;

  @Column({ type: 'varchar', length: 160, nullable: true })
  browserInstanceId!: string | null;

  @Column({ type: 'varchar', length: 160, nullable: true })
  providerId!: string | null;

  @Column({ type: 'varchar', length: 160, nullable: true })
  proxyId!: string | null;

  @Column({ type: 'varchar', length: 160, nullable: true })
  jobId!: string | null;

  @Column({ type: 'varchar', length: 160, nullable: true })
  installationId!: string | null;

  @Column({ type: 'varchar', length: 160, nullable: true })
  errorCode!: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  status!: string | null;

  /** Full sanitized canonical JSON line, preserved verbatim for lossless reads and gzip downloads. */
  @Column({ type: 'text' })
  record!: string;
}
