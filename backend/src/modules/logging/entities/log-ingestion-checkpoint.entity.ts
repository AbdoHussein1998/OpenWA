import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

import { DateTransformer } from '../../../common/transformers/date.transformer';
import { dateColumnType } from '../../../common/utils/column-types';
import { bigintToNumberTransformer } from '../../message/entities/message.entity';

/** Durable spool ingestion offset per NDJSON segment file in the shared `data` database. */
@Entity('log_ingestion_checkpoints')
@Index('IDX_log_ingestion_checkpoints_day', ['day'])
export class LogIngestionCheckpoint {
  @PrimaryColumn({ type: 'varchar', length: 255 })
  sourceKey!: string;

  @Column({ type: 'varchar', length: 10 })
  day!: string;

  @Column({ type: 'bigint', default: 0, transformer: bigintToNumberTransformer })
  byteOffset!: number;

  @Column({ type: 'boolean', default: false })
  discarding!: boolean;

  @Column({ type: 'integer', default: 0 })
  invalidCount!: number;

  @Column({ type: 'varchar', length: 160, default: '' })
  identity!: string;

  @Column({ type: 'boolean', default: false })
  complete!: boolean;

  @Column({ type: dateColumnType(), nullable: true, transformer: DateTransformer })
  updatedAt!: Date | null;
}
