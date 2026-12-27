import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

import { jsonColumnType } from '../../../common/utils/column-types';
import { bigintToNumberTransformer } from '../../message/entities/message.entity';

/** Derived operational incident summary stored in the shared `data` database. */
@Entity('log_incidents')
@Index('IDX_log_incidents_list_order', ['openedTs', 'incidentId'])
@Index('IDX_log_incidents_scope', ['scope'])
@Index('IDX_log_incidents_sessionId_openedTs', ['sessionId', 'openedTs'])
@Index('IDX_log_incidents_status_openedTs', ['status', 'openedTs'])
export class LogIncident {
  @PrimaryColumn({ type: 'varchar', length: 80 })
  incidentId!: string;

  @Column({ type: 'varchar', length: 64 })
  scope!: string;

  @Column({ type: 'bigint', transformer: bigintToNumberTransformer })
  openedTs!: number;

  @Column({ type: 'bigint', transformer: bigintToNumberTransformer })
  lastTs!: number;

  @Column({ type: 'varchar', length: 24 })
  status!: string;

  @Column({ type: 'varchar', length: 64 })
  category!: string;

  @Column({ type: 'varchar', length: 160, nullable: true })
  sessionId!: string | null;

  @Column({ type: jsonColumnType() })
  summary!: Record<string, unknown>;
}
