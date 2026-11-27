import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { dateColumnType } from '../../../common/utils/column-types';
import { DateTransformer } from '../../../common/transformers/date.transformer';
import { proxyIdColumnType } from './proxy-column-types';
import type { ProxyOperationState, ProxyOperationType } from '../domain/proxy-policy';

@Entity('proxy_operations')
@Index('IDX_proxy_operations_proxy_type', ['proxyId', 'type'])
@Index('UQ_proxy_operations_idempotency', ['actorId', 'endpointScope', 'idempotencyKey'], { unique: true })
export class ProxyOperation {
  @PrimaryGeneratedColumn('uuid')
  id!: string;
  @Column({ type: 'varchar', length: 32 })
  type!: ProxyOperationType;
  // Historical snapshot, intentionally not a proxy FK.
  @Column({ type: proxyIdColumnType(), nullable: true })
  proxyId!: string | null;
  @Column({ type: 'varchar', length: 190 })
  actorId!: string;
  @Column({ type: 'varchar', length: 190 })
  endpointScope!: string;
  @Column({ type: 'varchar', length: 128, nullable: true })
  idempotencyKey!: string | null;
  @Column({ type: 'varchar', length: 64, nullable: true })
  payloadHash!: string | null;
  @Column({ type: 'varchar', length: 16, default: 'ACCEPTED' })
  status!: ProxyOperationState;
  @Column({ type: 'int', default: 0 })
  affectedCount!: number;
  @Column({ type: 'varchar', length: 128, nullable: true })
  lastErrorCode!: string | null;
  @Column({ type: dateColumnType(), transformer: DateTransformer, nullable: true })
  completedAt!: Date | null;
  @CreateDateColumn()
  createdAt!: Date;
  @UpdateDateColumn()
  updatedAt!: Date;
}
