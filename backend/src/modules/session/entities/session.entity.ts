

import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';

import { DateTransformer } from '../../../common/transformers/date.transformer';
import {
  jsonColumnType,
  dateColumnType,
} from '../../../common/utils/column-types';
import type { AccountRestriction } from '../../../engine/interfaces/whatsapp-engine.interface';

import type { SessionLifecycleIntent } from '../../proxy/domain/proxy-policy';
import { proxyIdColumnType } from '../../proxy/entities/proxy-column-types';

export enum SessionStatus {
  CREATED = 'created',
  INITIALIZING = 'initializing',
  QR_READY = 'qr_ready',
  AUTHENTICATING = 'authenticating',
  READY = 'ready',
  DISCONNECTED = 'disconnected',
  ACTION_REQUIRED = 'action_required',
  FAILED = 'failed',
}

@Entity('sessions')
export class Session {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({
    type: 'varchar',
    length: 100,
    unique: true,
  })
  name!: string;

  /**
   * Tenant owner of this WhatsApp session.
   *
   * NULL means this is a legacy/non-Team-Leader-owned session.
   *
   * This is intentionally NOT a TypeORM relation because TeamLeader lives
   * in the separate `main` database while Session lives in `data`.
   */
  @Index()
  @Column({
    type: 'varchar',
    length: 36,
    nullable: true,
  })
  ownerTeamLeaderId!: string | null;

  @Column({
    type: 'varchar',
    length: 50,
    default: SessionStatus.CREATED,
  })
  status!: SessionStatus;

  @Column({
    type: 'varchar',
    length: 20,
    nullable: true,
  })
  phone!: string | null;

  /**
   * Optional intended/display phone number supplied when the session
   * is created.
   *
   * This is metadata only and MUST NOT be used for authorization.
   */
  @Column({
    type: 'varchar',
    length: 20,
    nullable: true,
  })
  targetPhone!: string | null;

  @Column({
    type: 'varchar',
    length: 100,
    nullable: true,
  })
  pushName!: string | null;

  @Column({
    type: jsonColumnType(),
    default: '{}',
  })
  config!: Record<string, unknown>;

  // Managed route is additive. Migration owns the restrictive FK; no eager relation.
  @Index('IDX_sessions_assigned_proxy')
  @Column({ type: proxyIdColumnType(), nullable: true })
  assignedProxyId!: string | null;

  @Column({ type: 'int', default: 0 })
  proxyConfigVersion!: number;

  @Column({ type: 'varchar', length: 16, default: 'UNSPECIFIED' })
  lifecycleIntent!: SessionLifecycleIntent;

  @Column({ type: 'int', default: 0 })
  lifecycleGeneration!: number;

  // Null means unknown historical state. False means no launch admitted in this
  // database lineage (including an explicitly isolated fresh-pairing restore).
  @Column({ type: 'boolean', nullable: true })
  everStarted!: boolean | null;

  @Column({ type: 'boolean', default: false })
  legacyProxySecretRequired!: boolean;

  // Phase 3: Proxy per session
  @Column({
    type: 'varchar',
    length: 255,
    nullable: true,
  })
  proxyUrl!: string | null;

  @Column({
    type: 'varchar',
    length: 10,
    nullable: true,
  })
  proxyType!:
    | 'http'
    | 'https'
    | 'socks4'
    | 'socks5'
    | null;

  @Column({
    type: dateColumnType(),
    nullable: true,
    transformer: DateTransformer,
  })
  connectedAt!: Date | null;

  @Column({
    type: dateColumnType(),
    nullable: true,
    transformer: DateTransformer,
  })
  lastActiveAt!: Date | null;

  /**
   * Which process currently hosts this session's engine, or NULL when nobody does.
   *
   * A session's engine lives in exactly one process. Recording the owner is what lets a booting
   * process tell "my own leftovers, which really are dead" from "another process's live session",
   * which it previously could not and so reset both.
   */
  @Column({
    type: 'varchar',
    length: 190,
    nullable: true,
  })
  nodeId!: string | null;

  @Column({
    type: dateColumnType(),
    nullable: true,
    transformer: DateTransformer,
  })
  claimedAt!: Date | null;

  /**
   * Where the owning node answers HTTP, so a peer can forward a request it cannot serve (the
   * engine lives with the owner). Written at claim time from NODE_URL; null when the operator has
   * not configured routing — a peer then answers 409 instead of forwarding.
   */
  @Column({
    type: 'varchar',
    length: 2048,
    nullable: true,
  })
  nodeUrl!: string | null;

  /**
   * When the claim above stops being honoured. A process that dies without releasing leaves a row
   * pointing at an owner that is gone, so the claim expires rather than requiring a clean shutdown
   * to recover; a running owner keeps extending it.
   */
  @Column({
    type: dateColumnType(),
    nullable: true,
    transformer: DateTransformer,
  })
  leaseExpiresAt!: Date | null;

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;

  /**
   * Transient (non-persisted) human-readable reason for the most recent terminal
   * engine failure. Populated at read time from the in-memory error map so the
   * dashboard can explain a FAILED status; intentionally not a column because it
   * is runtime state that resets when the engine re-initializes.
   */
  lastError?: string;

  /**
   * Transient (non-persisted) restriction WhatsApp currently has in force on this session's account,
   * or null when there is none. Populated at read time from SessionRestrictionStore, which explains
   * why it is runtime state rather than a column.
   */
  restriction?: AccountRestriction | null;
}


