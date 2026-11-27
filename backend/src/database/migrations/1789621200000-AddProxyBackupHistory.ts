import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddProxyBackupHistory1789621200000 implements MigrationInterface {
  name = 'AddProxyBackupHistory1789621200000';
  async up(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive) throw new Error('PROXY_BACKUP_MIGRATION_REQUIRES_TRANSACTION');
    await runner.query(`CREATE TABLE "proxy_backup_history" (
      "kind" varchar(32) NOT NULL, "id" varchar(36) NOT NULL, "payload" text NOT NULL,
      PRIMARY KEY ("kind", "id"), CHECK ("kind" IN ('operation','job','attempt','legacy-route')))`);
  }
  async down(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive) throw new Error('PROXY_BACKUP_MIGRATION_REQUIRES_TRANSACTION');
    if ((await runner.query('SELECT 1 FROM "proxy_backup_history" LIMIT 1')).length) throw new Error('PROXY_BACKUP_HISTORY_PREVENTS_DOWNGRADE');
    await runner.query('DROP TABLE "proxy_backup_history"');
  }
}
