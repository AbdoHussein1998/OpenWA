import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import type { Action } from '../chat-history.policy';

// A nullable unique key serializes admission across processes without holding a
// database transaction during browser I/O. Completed rows retain their quota.
@Entity('chat_history_attempts')
@Index('UQ_history_active', ['active'], { unique: true })
@Index('IDX_history_session', ['sessionId', 'started'])
@Index('IDX_history_expiry', ['started'])
export class HistoryAttempt {
  @PrimaryColumn('varchar') id!: string;
  @Column('varchar') sessionId!: string;
  @Column('varchar') actor!: string;
  @Column('varchar') chat!: string;
  @Column('varchar') action!: Action;
  @Column('varchar') outcome!: string;
  @Column('varchar', { nullable: true }) active!: string | null;
  @Column('varchar', { nullable: true }) cursor!: string | null;
  @Column('bigint') started!: string;
  @Column('bigint') expires!: string;
  @Column('integer', { default: 0 }) depth!: number;
  @Column('integer', { default: 0 }) returned!: number;
}
