import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { dateColumnType } from '../../../common/utils/column-types';
import { DateTransformer } from '../../../common/transformers/date.transformer';
import type { NetworkProxyProtocol } from '../../../engine/network/effective-network-config';
import type { ProxyState } from '../domain/proxy-policy';

@Entity('proxies')
@Index('IDX_proxies_status_id', ['status', 'id'])
export class Proxy {
  @PrimaryGeneratedColumn('uuid')
  id!: string;
  @Column({ type: 'varchar', length: 100 })
  name!: string;
  @Column({ type: 'varchar', length: 10 })
  scheme!: NetworkProxyProtocol;
  @Column({ type: 'varchar', length: 253 })
  host!: string;
  @Column({ type: 'int' })
  port!: number;
  @Column({ type: 'varchar', length: 20, default: 'none' })
  authMethod!: 'none' | 'username-password';
  /** Write-only envelope; never use entity spreading as an API projection. */
  @Column({ type: 'text', nullable: true, select: false })
  secretEncrypted!: string | null;
  @Column({ type: 'boolean', default: false })
  secretRequired!: boolean;
  @Column({ type: 'varchar', length: 16, default: 'SAVED' })
  status!: ProxyState;
  @Column({ type: 'int', nullable: true })
  capacity!: number | null;
  @Column({ type: 'int', default: 0 })
  configRevision!: number;
  @Column({ type: dateColumnType(), transformer: DateTransformer, nullable: true })
  deployedAt!: Date | null;
  @Column({ type: 'varchar', length: 32, nullable: true })
  lastTestStatus!: string | null;
  @Column({ type: dateColumnType(), transformer: DateTransformer, nullable: true })
  lastTestAt!: Date | null;
  @Column({ type: 'varchar', length: 45, nullable: true })
  lastExitIp!: string | null;
  @Column({ type: 'int', nullable: true })
  lastLatencyMs!: number | null;
  @CreateDateColumn()
  createdAt!: Date;
  @UpdateDateColumn()
  updatedAt!: Date;
}
