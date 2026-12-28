import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
@Entity('session_restart_operations')
@Index('IDX_restart_history', ['sessionId', 'startedAt'])
@Index('UQ_restart_active', ['activeSession'], { unique: true })
export class SessionRestartOperation {
  @PrimaryColumn('varchar') requestId!: string;
  @Column('varchar') sessionId!: string;
  @Column('varchar', { nullable: true }) activeSession!: string | null;
  @Column('varchar') actor!: string;
  @Column('varchar') revision!: string;
  @Column('varchar') predecessor!: string;
  @Column('varchar') owner!: string;
  @Column('int') generation!: number;
  @Column('int') version!: number;
  @Column('bigint') startedAt!: string;
  @Column('varchar') state!: string;
  @Column('varchar', { nullable: true }) reason!: string | null;
  @Column('varchar', { nullable: true }) replacement!: string | null;
  @Column('bigint', { nullable: true }) finishedAt!: string | null;
}
