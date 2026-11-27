import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Additive: do not infer historical proof. Migration-owned checks and partial unique index. */
export class AddSessionRuntimeAttempts1789617600000 implements MigrationInterface {
  name = 'AddSessionRuntimeAttempts1789617600000';
  async up(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive) throw new Error('RUNTIME_ATTEMPT_MIGRATION_REQUIRES_TRANSACTION');
    const date = runner.connection.options.type === 'postgres' ? 'timestamp' : 'text';
    await runner.query(`CREATE TABLE "session_runtime_attempts" (
      "id" varchar(36) PRIMARY KEY NOT NULL, "sessionId" varchar(36) NOT NULL,
      "ownerId" varchar(190) NOT NULL, "incarnation" varchar(36) NOT NULL,
      "proxyConfigVersion" integer NOT NULL, "lifecycleGeneration" integer NOT NULL,
      "runtimeKind" varchar(32) NOT NULL, "providerFingerprint" varchar(64) NOT NULL,
      "state" varchar(16) NOT NULL, "retirementReference" varchar(255),
      "reservedAt" ${date} NOT NULL, "retiredAt" ${date},
      CHECK ("proxyConfigVersion" BETWEEN 0 AND 2147483647),
      CHECK ("lifecycleGeneration" BETWEEN 0 AND 2147483647),
      CHECK ("runtimeKind" IN ('baileys','chromium-direct','managed-cdp')),
      CHECK ("state" IN ('RESERVED','ACTIVE','RETIRING','RETIRED')),
      CHECK (("state" = 'RETIRED' AND "retiredAt" IS NOT NULL) OR ("state" <> 'RETIRED' AND "retiredAt" IS NULL)),
      CHECK (("state" IN ('RETIRING','RETIRED') AND "retirementReference" IS NOT NULL) OR
        ("state" IN ('RESERVED','ACTIVE') AND "retirementReference" IS NULL))
    )`);
    await runner.query('CREATE INDEX "IDX_runtime_attempt_session" ON "session_runtime_attempts" ("sessionId")');
    await runner.query('CREATE UNIQUE INDEX "UQ_runtime_attempt_open" ON "session_runtime_attempts" ("sessionId") WHERE "retiredAt" IS NULL');
  }
  async down(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive) throw new Error('RUNTIME_ATTEMPT_MIGRATION_REQUIRES_TRANSACTION');
    if ((await runner.query('SELECT "id" FROM "session_runtime_attempts" LIMIT 1')).length) {
      throw new Error('RUNTIME_ATTEMPT_HISTORY_PREVENTS_DOWNGRADE');
    }
    await runner.query('DROP TABLE "session_runtime_attempts"');
  }
}
