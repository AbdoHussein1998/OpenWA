import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { dateColumnType } from '../../../common/utils/column-types';
import { DateTransformer } from '../../../common/transformers/date.transformer';
import { proxyIdColumnType } from './proxy-column-types';
import type { ProxyJobAction, ProxyJobState, ProxyOperationType } from '../domain/proxy-policy';

@Entity('proxy_reconfiguration_jobs')
@Index('UQ_proxy_jobs_operation_session', ['operationId', 'sessionId'], { unique: true })
@Index('IDX_proxy_jobs_status_lease', ['status', 'leaseUntil'])
@Index('IDX_proxy_jobs_session_generation', ['sessionId', 'desiredLifecycleGeneration'])
@Index('IDX_proxy_jobs_status_retry', ['status', 'nextAttemptAt'])
export class ProxyReconfigurationJob {
  @PrimaryGeneratedColumn('uuid')
  id!: string;
  // Restrictive operation FK enforced by the migration. Session ID is a historical snapshot.
  @Column({ type: proxyIdColumnType() })
  operationId!: string;
  @Column({ type: 'varchar', length: 36 })
  sessionId!: string;
  @Column({ type: 'int' })
  desiredProxyConfigVersion!: number;
  @Column({ type: 'int' })
  desiredLifecycleGeneration!: number;
  @Column({ type: 'varchar', length: 32 })
  reason!: ProxyOperationType;
  @Column({ type: 'varchar', length: 32 })
  action!: ProxyJobAction;
  @Column({ type: 'varchar', length: 16, default: 'PENDING' })
  status!: ProxyJobState;
  @Column({ type: 'int', default: 0 })
  attempts!: number;
  @Column({ type: 'varchar', length: 128, nullable: true })
  lastErrorCode!: string | null;
  @Column({ type: 'varchar', length: 190, nullable: true })
  leaseOwner!: string | null;
  @Column({ type: 'varchar', length: 128, nullable: true, select: false })
  leaseToken!: string | null;
  @Column({ type: dateColumnType(), transformer: DateTransformer, nullable: true })
  leaseUntil!: Date | null;
  @Column({ type: dateColumnType(), transformer: DateTransformer, nullable: true })
  nextAttemptAt!: Date | null;
  // Opaque, non-secret runtime identity only. Phase 9 maps actual supervisor evidence.
  @Column({ type: 'varchar', length: 255, nullable: true })
  retirementAttemptId!: string | null;
  @Column({ type: 'varchar', length: 190, nullable: true })
  retirementOwnerId!: string | null;
  @Column({ type: 'boolean', default: false })
  retirementRequired!: boolean;
  @Column({ type: dateColumnType(), transformer: DateTransformer, nullable: true })
  retirementVerifiedAt!: Date | null;
  @Column({ type: dateColumnType(), transformer: DateTransformer, nullable: true })
  completedAt!: Date | null;
  @CreateDateColumn()
  createdAt!: Date;
  @UpdateDateColumn()
  updatedAt!: Date;
}
