import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

import { jsonColumnType } from '../../../common/utils/column-types';
import { bigintToNumberTransformer } from '../../message/entities/message.entity';
import type { IncidentEvidence } from '../../../common/services/logging/log-incident-classifier';

/** Structured incident evidence rows replayed deterministically per scope. */
@Entity('log_incident_evidence')
@Index('IDX_log_incident_evidence_order', ['scope', 'ts', 'bootId', 'seq', 'eventId'])
export class LogIncidentEvidence {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  scope!: string;

  @PrimaryColumn({ type: 'varchar', length: 160 })
  eventId!: string;

  @Column({ type: 'bigint', transformer: bigintToNumberTransformer })
  ts!: number;

  @Column({ type: 'varchar', length: 160 })
  bootId!: string;

  @Column({ type: 'integer', default: 0 })
  seq!: number;

  @Column({ type: jsonColumnType() })
  evidence!: IncidentEvidence;
}
