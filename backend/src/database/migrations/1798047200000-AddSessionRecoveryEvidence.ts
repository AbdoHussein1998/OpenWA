import { MigrationInterface, QueryRunner } from 'typeorm';
export class AddSessionRecoveryEvidence1798047200000 implements MigrationInterface {
  async up(r: QueryRunner) {
    await r.query(`CREATE TABLE IF NOT EXISTS session_runtime_bindings (
     "browserId" varchar PRIMARY KEY NOT NULL, "attemptId" varchar NOT NULL,
     "incarnation" varchar NOT NULL,"sessionId" varchar NOT NULL,
     "fingerprint" varchar NOT NULL, "boundAt" bigint NOT NULL)`);
    await r.query('CREATE INDEX IF NOT EXISTS "IDX_binding_attempt" ON session_runtime_bindings ("attemptId")');
    await r.query(`CREATE TABLE IF NOT EXISTS session_recovery_operations (
     "requestId" varchar PRIMARY KEY NOT NULL, "sessionId" varchar NOT NULL,
     "actor" varchar NOT NULL, "revision" varchar NOT NULL, "result" varchar NOT NULL,
     "completedAt" bigint NOT NULL, "audited" integer NOT NULL DEFAULT 0, "evidence" text NOT NULL)`);
  }
  async down(r: QueryRunner) {
    await r.query('DROP TABLE session_recovery_operations');
    await r.query('DROP TABLE session_runtime_bindings');
  }
}
