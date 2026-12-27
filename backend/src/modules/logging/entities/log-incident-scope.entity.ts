import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

import { bigintToNumberTransformer } from '../../message/entities/message.entity';

/** Per-scope incident evidence counters and overflow marker. */
@Entity('log_incident_scopes')
@Index('IDX_log_incident_scopes_lastTs', ['lastTs'])
export class LogIncidentScope {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  scope!: string;

  @Column({ type: 'bigint', transformer: bigintToNumberTransformer })
  lastTs!: number;

  @Column({ type: 'integer', default: 0 })
  evidenceCount!: number;

  @Column({ type: 'boolean', default: false })
  overflow!: boolean;
}
