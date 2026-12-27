import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

import { bigintToNumberTransformer } from '../../message/entities/message.entity';

/** Many-to-many link connecting derived incidents to their supporting `log_events` IDs. */
@Entity('log_incident_links')
@Index('IDX_log_incident_links_eventId', ['eventId'])
@Index('IDX_log_incident_links_scope', ['scope'])
export class LogIncidentLink {
  @PrimaryColumn({ type: 'varchar', length: 80 })
  incidentId!: string;

  @PrimaryColumn({ type: 'varchar', length: 160 })
  eventId!: string;

  @Column({ type: 'varchar', length: 64 })
  scope!: string;

  @Column({ type: 'bigint', transformer: bigintToNumberTransformer })
  ts!: number;
}
