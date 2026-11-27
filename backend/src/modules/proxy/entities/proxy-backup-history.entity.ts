import { Column, Entity, PrimaryColumn } from 'typeorm';

/** Imported archival records are intentionally never consulted by runtime admission or job recovery. */
@Entity('proxy_backup_history')
export class ProxyBackupHistory {
  @PrimaryColumn({type:'varchar',length:32}) kind!: string;
  @PrimaryColumn({type:'varchar',length:36}) id!: string;
  @Column({type:'text'}) payload!: string;
}
