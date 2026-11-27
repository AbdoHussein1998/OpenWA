import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import { dateColumnType } from '../../../common/utils/column-types';
import { DateTransformer } from '../../../common/transformers/date.transformer';
import type { TrackedEngineRuntimeKind } from '../../../engine/interfaces/engine-runtime.interface';

export type RuntimeAttemptState = 'RESERVED' | 'ACTIVE' | 'RETIRING' | 'RETIRED';
export type TrackedRuntimeKind = TrackedEngineRuntimeKind;

/** Internal lineage ledger. Session ID is a retained historical reference, not a cascading FK. */
@Entity('session_runtime_attempts')
@Index('IDX_runtime_attempt_session', ['sessionId'])
@Index('UQ_runtime_attempt_open', ['sessionId'], { unique: true, where: '"retiredAt" IS NULL' })
export class SessionRuntimeAttempt {
  @PrimaryColumn({ type: 'varchar', length: 36 }) id!: string;
  @Column({ type: 'varchar', length: 36 }) sessionId!: string;
  @Column({ type: 'varchar', length: 190 }) ownerId!: string;
  @Column({ type: 'varchar', length: 36 }) incarnation!: string;
  @Column({ type: 'int' }) proxyConfigVersion!: number;
  @Column({ type: 'int' }) lifecycleGeneration!: number;
  @Column({ type: 'varchar', length: 32 }) runtimeKind!: TrackedRuntimeKind;
  @Column({ type: 'varchar', length: 64 }) providerFingerprint!: string;
  @Column({ type: 'varchar', length: 16 }) state!: RuntimeAttemptState;
  @Column({ type: 'varchar', length: 255, nullable: true }) retirementReference!: string | null;
  @Column({ type: dateColumnType(), transformer: DateTransformer }) reservedAt!: Date;
  @Column({ type: dateColumnType(), transformer: DateTransformer, nullable: true }) retiredAt!: Date | null;
}
