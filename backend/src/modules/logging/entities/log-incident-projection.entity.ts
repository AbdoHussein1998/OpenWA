import { Column, Entity, PrimaryColumn } from 'typeorm';

import { bigintToNumberTransformer } from '../../message/entities/message.entity';

/** Singleton projection cursor tracking incremental incident derivation from `log_events`. */
@Entity('log_incident_projection')
export class LogIncidentProjection {
  @PrimaryColumn({ type: 'integer' })
  id!: number;

  @Column({ type: 'bigint', default: 0, transformer: bigintToNumberTransformer })
  cursor!: number;

  @Column({ type: 'bigint', default: 0, transformer: bigintToNumberTransformer })
  lostRows!: number;
}
