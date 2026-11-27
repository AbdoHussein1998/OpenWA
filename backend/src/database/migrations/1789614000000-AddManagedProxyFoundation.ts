import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Additive schema only. Never allocate, infer historical intent, or rewrite credentials. */
export class AddManagedProxyFoundation1789614000000 implements MigrationInterface {
  name = 'AddManagedProxyFoundation1789614000000';

  async up(runner: QueryRunner): Promise<void> {
    this.assertTransaction(runner);
    const pg = runner.connection.options.type === 'postgres';
    const id = pg ? 'uuid' : 'varchar';
    const primary = `${id} PRIMARY KEY NOT NULL${pg ? ' DEFAULT gen_random_uuid()' : ''}`;
    const date = pg ? 'timestamp' : 'text';
    const stamp = pg ? 'timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP' : "datetime NOT NULL DEFAULT (datetime('now'))";
    const no = pg ? 'false' : '0';
    await runner.query(`CREATE TABLE "proxies" (
      "id" ${primary}, "name" varchar(100) NOT NULL, "scheme" varchar(10) NOT NULL,
      "host" varchar(253) NOT NULL, "port" integer NOT NULL,
      "authMethod" varchar(20) NOT NULL DEFAULT 'none', "secretEncrypted" text,
      "secretRequired" boolean NOT NULL DEFAULT ${no}, "status" varchar(16) NOT NULL DEFAULT 'SAVED',
      "capacity" integer, "configRevision" integer NOT NULL DEFAULT 0, "deployedAt" ${date},
      "lastTestStatus" varchar(32), "lastTestAt" ${date}, "lastExitIp" varchar(45), "lastLatencyMs" integer,
      "createdAt" ${stamp}, "updatedAt" ${stamp},
      CHECK ("scheme" IN ('http','https','socks4','socks5')),
      CHECK ("port" BETWEEN 1 AND 65535), CHECK ("authMethod" IN ('none','username-password')),
      CHECK ("status" IN ('SAVED','DEPLOYED','DELETING')),
      CHECK ("capacity" IS NULL OR "capacity" BETWEEN 1 AND 2147483647),
      CHECK ("status" <> 'DEPLOYED' OR ("capacity" IS NOT NULL AND "deployedAt" IS NOT NULL)),
      CHECK ("configRevision" BETWEEN 0 AND 2147483647), CHECK ("lastLatencyMs" IS NULL OR "lastLatencyMs" >= 0)
    )`);
    await runner.query(`CREATE TABLE "proxy_operations" (
      "id" ${primary}, "type" varchar(32) NOT NULL, "proxyId" ${id},
      "actorId" varchar(190) NOT NULL, "endpointScope" varchar(190) NOT NULL,
      "idempotencyKey" varchar(128), "payloadHash" varchar(64), "status" varchar(16) NOT NULL DEFAULT 'ACCEPTED',
      "affectedCount" integer NOT NULL DEFAULT 0, "lastErrorCode" varchar(128), "completedAt" ${date},
      "createdAt" ${stamp}, "updatedAt" ${stamp},
      CHECK ("type" IN ('ADMIN_ASSIGN','ADMIN_REASSIGN','ADMIN_UNASSIGN','PROXY_UPDATE','PROXY_DELETE')),
      CHECK ("status" IN ('ACCEPTED','PROCESSING','COMPLETED','FAILED','SUPERSEDED')),
      CHECK ("affectedCount" BETWEEN 0 AND 2147483647),
      CHECK (("idempotencyKey" IS NULL AND "payloadHash" IS NULL) OR ("idempotencyKey" IS NOT NULL AND "payloadHash" IS NOT NULL))
    )`);
    await runner.query(`CREATE TABLE "proxy_reconfiguration_jobs" (
      "id" ${primary}, "operationId" ${id} NOT NULL, "sessionId" varchar(36) NOT NULL,
      "desiredProxyConfigVersion" integer NOT NULL, "desiredLifecycleGeneration" integer NOT NULL,
      "reason" varchar(32) NOT NULL, "action" varchar(32) NOT NULL,
      "status" varchar(16) NOT NULL DEFAULT 'PENDING', "attempts" integer NOT NULL DEFAULT 0,
      "lastErrorCode" varchar(128), "leaseOwner" varchar(190), "leaseToken" varchar(128), "leaseUntil" ${date},
      "nextAttemptAt" ${date}, "retirementAttemptId" varchar(255), "retirementOwnerId" varchar(190),
      "retirementRequired" boolean NOT NULL DEFAULT ${no}, "retirementVerifiedAt" ${date}, "completedAt" ${date},
      "createdAt" ${stamp}, "updatedAt" ${stamp},
      CONSTRAINT "FK_proxy_jobs_operation" FOREIGN KEY ("operationId") REFERENCES "proxy_operations"("id") ON DELETE RESTRICT,
      CHECK ("reason" IN ('ADMIN_ASSIGN','ADMIN_REASSIGN','ADMIN_UNASSIGN','PROXY_UPDATE','PROXY_DELETE')),
      CHECK ("action" IN ('RESTART_IF_RUNNING','START_IF_AUTHORIZED','KEEP_STOPPED','STOP_ONLY')),
      CHECK ("status" IN ('PENDING','RUNNING','SUCCEEDED','FAILED','SUPERSEDED')),
      CHECK ("desiredProxyConfigVersion" BETWEEN 0 AND 2147483647),
      CHECK ("desiredLifecycleGeneration" BETWEEN 0 AND 2147483647), CHECK ("attempts" BETWEEN 0 AND 2147483647)
    )`);
    // Inline REFERENCES on a nullable new column is supported by SQLite ALTER TABLE ADD COLUMN.
    // Unlike a table rebuild this preserves sessions' rowids, existing triggers, indexes and inbound FKs.
    await runner.query(`ALTER TABLE "sessions" ADD COLUMN "assignedProxyId" ${id} CONSTRAINT "FK_sessions_assigned_proxy" REFERENCES "proxies"("id") ON DELETE RESTRICT`);
    await runner.query(`ALTER TABLE "sessions" ADD COLUMN "proxyConfigVersion" integer NOT NULL DEFAULT 0 CHECK ("proxyConfigVersion" BETWEEN 0 AND 2147483647)`);
    await runner.query(`ALTER TABLE "sessions" ADD COLUMN "lifecycleIntent" varchar(16) NOT NULL DEFAULT 'UNSPECIFIED' CHECK ("lifecycleIntent" IN ('UNSPECIFIED','RUN','STOP'))`);
    await runner.query(`ALTER TABLE "sessions" ADD COLUMN "lifecycleGeneration" integer NOT NULL DEFAULT 0 CHECK ("lifecycleGeneration" BETWEEN 0 AND 2147483647)`);
    await runner.query(`ALTER TABLE "sessions" ADD COLUMN "everStarted" boolean`);
    await runner.query(`ALTER TABLE "sessions" ADD COLUMN "legacyProxySecretRequired" boolean NOT NULL DEFAULT ${no}`);
    for (const statement of [
      'CREATE INDEX "IDX_sessions_assigned_proxy" ON "sessions" ("assignedProxyId")',
      'CREATE INDEX "IDX_proxies_status_id" ON "proxies" ("status", "id")',
      'CREATE INDEX "IDX_proxy_operations_proxy_type" ON "proxy_operations" ("proxyId", "type")',
      'CREATE UNIQUE INDEX "UQ_proxy_operations_idempotency" ON "proxy_operations" ("actorId", "endpointScope", "idempotencyKey")',
      'CREATE UNIQUE INDEX "UQ_proxy_jobs_operation_session" ON "proxy_reconfiguration_jobs" ("operationId", "sessionId")',
      'CREATE INDEX "IDX_proxy_jobs_status_lease" ON "proxy_reconfiguration_jobs" ("status", "leaseUntil")',
      'CREATE INDEX "IDX_proxy_jobs_session_generation" ON "proxy_reconfiguration_jobs" ("sessionId", "desiredLifecycleGeneration")',
      'CREATE INDEX "IDX_proxy_jobs_status_retry" ON "proxy_reconfiguration_jobs" ("status", "nextAttemptAt")',
    ]) await runner.query(statement);
    if (!pg) {
      // Infrastructure singleton, not application data or a backup row.
      await runner.query('CREATE TABLE "proxy_allocation_lock" ("id" integer PRIMARY KEY CHECK ("id" = 1))');
      await runner.query('INSERT INTO "proxy_allocation_lock" ("id") VALUES (1)');
      await this.checkSqliteForeignKeys(runner);
    }
  }

  async down(runner: QueryRunner): Promise<void> {
    this.assertTransaction(runner);
    const pg = runner.connection.options.type === 'postgres';
    if (pg) {
      await runner.query('LOCK TABLE "sessions", "proxies", "proxy_operations", "proxy_reconfiguration_jobs" IN ACCESS EXCLUSIVE MODE');
    } else {
      await runner.query('UPDATE "proxy_allocation_lock" SET "id" = "id" WHERE "id" = 1');
    }
    // Refuse even completed history and nondefault generation/intent: downgrade cannot represent it.
    for (const table of ['proxies', 'proxy_operations', 'proxy_reconfiguration_jobs']) {
      const rows = await runner.query(`SELECT 1 FROM "${table}" LIMIT 1`);
      if (rows.length) throw new Error('PROXY_DOWNGRADE_REQUIRES_EMPTY_SCHEMA');
    }
    const changed = await runner.query(`SELECT 1 FROM "sessions" WHERE "assignedProxyId" IS NOT NULL
      OR "proxyConfigVersion" <> 0 OR "lifecycleGeneration" <> 0 OR "lifecycleIntent" <> 'UNSPECIFIED'
      OR "everStarted" IS NOT NULL OR "legacyProxySecretRequired" = ${pg ? 'true' : '1'} LIMIT 1`);
    if (changed.length) throw new Error('PROXY_DOWNGRADE_REQUIRES_EMPTY_SCHEMA');
    await runner.query('DROP INDEX "IDX_sessions_assigned_proxy"');
    for (const column of ['legacyProxySecretRequired', 'everStarted', 'lifecycleGeneration', 'lifecycleIntent', 'proxyConfigVersion', 'assignedProxyId']) {
      await runner.query(`ALTER TABLE "sessions" DROP COLUMN "${column}"`);
    }
    await runner.query('DROP TABLE "proxy_reconfiguration_jobs"');
    await runner.query('DROP TABLE "proxy_operations"');
    await runner.query('DROP TABLE "proxies"');
    if (!pg) {
      await runner.query('DROP TABLE "proxy_allocation_lock"');
      await this.checkSqliteForeignKeys(runner);
    }
  }

  private assertTransaction(runner: QueryRunner): void {
    if (!runner.isTransactionActive) throw new Error('PROXY_MIGRATION_REQUIRES_TRANSACTION');
    if (!['postgres', 'better-sqlite3'].includes(runner.connection.options.type)) throw new Error('PROXY_DATABASE_UNSUPPORTED');
  }

  private async checkSqliteForeignKeys(runner: QueryRunner): Promise<void> {
    // Check only new constraints here; do not make unrelated historical orphan tables a new blocker.
    for (const table of ['sessions', 'proxy_reconfiguration_jobs']) {
      if (await runner.hasTable(table)) {
        const rows = await runner.query(`PRAGMA foreign_key_check("${table}")`);
        if (rows.length) throw new Error('PROXY_MIGRATION_FOREIGN_KEY_CHECK_FAILED');
      }
    }
  }
}
