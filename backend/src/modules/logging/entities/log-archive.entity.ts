import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

import { DateTransformer } from '../../../common/transformers/date.transformer';
import { dateColumnType } from '../../../common/utils/column-types';
import { bigintToNumberTransformer } from '../../message/entities/message.entity';

/**
 * Metadata record for each sealed spool segment committed into `log_events`
 * on the shared `data` database. Replaces the filesystem-only `.archive.json`
 * catalog so archive lists, history queries, and gzip NDJSON downloads continue
 * working after the 24-hour local disk spool files are removed.
 */
@Entity('log_archives')
@Index('UQ_log_archives_segmentKey', ['segmentKey'], { unique: true })
@Index('IDX_log_archives_dateUtc', ['dateUtc'])
export class LogArchive {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id!: string;

  @Column({ type: 'varchar', length: 255 })
  segmentKey!: string;

  @Column({ type: 'varchar', length: 10 })
  dateUtc!: string;

  @Column({ type: 'varchar', length: 160 })
  instanceId!: string;

  @Column({ type: 'varchar', length: 24, default: 'complete' })
  status!: string;

  @Column({ type: 'varchar', length: 64 })
  sha256!: string;

  @Column({ type: 'integer', default: 0 })
  entryCount!: number;

  @Column({ type: 'bigint', default: 0, transformer: bigintToNumberTransformer })
  uncompressedBytes!: number;

  @Column({ type: 'bigint', default: 0, transformer: bigintToNumberTransformer })
  compressedBytes!: number;

  @Column({ type: dateColumnType(), nullable: true, transformer: DateTransformer })
  firstEventAt!: Date | null;

  @Column({ type: dateColumnType(), nullable: true, transformer: DateTransformer })
  lastEventAt!: Date | null;

  @Column({ type: dateColumnType(), transformer: DateTransformer })
  createdAt!: Date;

  @Column({ type: dateColumnType(), nullable: true, transformer: DateTransformer })
  completedAt!: Date | null;
}
