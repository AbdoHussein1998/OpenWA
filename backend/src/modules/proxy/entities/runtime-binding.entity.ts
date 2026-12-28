import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

// Append one binding per launch. Multiple initialization attempts can share a reservation.
@Entity('session_runtime_bindings')
@Index('IDX_binding_attempt', ['attemptId'])
export class RuntimeBinding {
  @PrimaryColumn('varchar') browserId!: string;
  @Column('varchar') attemptId!: string;
  @Column('varchar') incarnation!: string;
  @Column('varchar') sessionId!: string;
  @Column('varchar') fingerprint!: string;
  @Column('bigint') boundAt!: string;
}

@Entity('session_recovery_operations')
export class RecoveryOperation {
  @PrimaryColumn('varchar') requestId!: string;
  @Column('varchar') sessionId!: string;
  @Column('varchar') actor!: string;
  @Column('varchar') revision!: string;
  @Column('varchar') result!: string;
  @Column('bigint') completedAt!: string;
  @Column('integer', { default: 0 }) audited!: number;
  @Column('text') evidence!: string;
}
